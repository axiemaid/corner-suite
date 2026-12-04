const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { exec, execSync } = require('child_process');
const bsv = require('bsv');

const app = express();
const PORT = 3072;
const ROOT = __dirname;
const TMP = path.join(ROOT, 'tmp');
const INBOX = path.join(ROOT, 'inbox');

fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(INBOX, { recursive: true });

// --- Config ---
const PROTOCOL_PREFIX = Buffer.from('CORNER');
const SATS_PER_BYTE = 0.1;
const WALLET_PATH = path.join(process.env.HOME || '/root', '.openclaw', 'cardimg-explorer-wallet.json');
const WoC_API = 'https://api.whatsonchain.com/v1/bsv/main';
const LEDGER_PATH = path.join(ROOT, 'corner-ledger.json');
const ALIGN_SCRIPT = path.join(process.env.HOME, '.openclaw', 'corner-align', 'align_corner.py');
const ALIGN_TEMPLATES = path.join(process.env.HOME, '.openclaw', 'corner-align', 'templates');

// --- Ledger ---
function loadLedger() {
  try { return JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8')) }
  catch { return [] }
}
function saveLedger(entry) {
  const ledger = loadLedger();
  ledger.push(entry);
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2));
}

// --- Spent outpoint tracking ---
const SPENT_FILE = path.join(ROOT, 'spent-outpoints.json');
function loadSpent() {
  try { return JSON.parse(fs.readFileSync(SPENT_FILE, 'utf8')) }
  catch { return [] }
}
function saveSpent(list) {
  fs.writeFileSync(SPENT_FILE, JSON.stringify(list, null, 2));
}
function markSpent(outpoints) {
  const spent = loadSpent();
  for (const o of outpoints) {
    const key = `${o.txid}:${o.vout}`;
    if (!spent.includes(key)) spent.push(key);
  }
  saveSpent(spent);
}
function isSpent(txid, vout) {
  return loadSpent().includes(`${txid}:${vout}`);
}

// --- Image conversion ---
function convertToJpeg(imgPath) {
  const ext = path.extname(imgPath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') {
    return fs.readFileSync(imgPath);
  }
  const tmpJpg = path.join(TMP, 'convert-' + Date.now() + '-' + path.basename(imgPath, ext) + '.jpg');
  try {
    execSync(`sips -s format jpeg -s formatOptions 95 "${imgPath}" --out "${tmpJpg}"`, { timeout: 30000 });
    const buf = fs.readFileSync(tmpJpg);
    fs.unlinkSync(tmpJpg);
    return buf;
  } catch {
    try {
      execSync(`sips -s format jpeg "${imgPath}" --out "${tmpJpg}"`, { timeout: 30000 });
      const buf = fs.readFileSync(tmpJpg);
      fs.unlinkSync(tmpJpg);
      return buf;
    } catch {
      return fs.readFileSync(imgPath);
    }
  }
}

// --- Wallet ---
function loadWallet() {
  if (!fs.existsSync(WALLET_PATH)) {
    console.error('Wallet not found:', WALLET_PATH);
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'));
  return {
    priv: bsv.PrivateKey.fromWIF(data.wif),
    addr: bsv.Address.fromString(data.address)
  };
}

let _wallet = null;
function getWallet() {
  if (!_wallet) _wallet = loadWallet();
  return _wallet;
}

// --- WoC ---
async function wocGet(url, retries = 5) {
  for (let i = 0; i < retries; i++) {
    const res = await fetch(url);
    if (res.ok) return res;
    if (res.status === 429) {
      const wait = 2000 * (i + 1);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    throw new Error(`WoC error: ${res.status}`);
  }
  throw new Error('WoC rate limited after retries');
}

async function getUtxos(addr) {
  const res = await wocGet(`${WoC_API}/address/${addr}/unspent`);
  const data = await res.json();
  return data
    .filter(u => u.value > 1000 && !isSpent(u.tx_hash, u.tx_pos))
    .sort((a, b) => a.value - b.value)
    .map(u => ({ txid: u.tx_hash, vout: u.tx_pos, satoshis: u.value }));
}

// --- Build TX ---
function buildTx(imageBuf, wallet, utxos) {
  const tx = new bsv.Transaction();
  let inputSats = 0;
  const usedOutpoints = [];
  for (const u of utxos) {
    tx.from({
      txId: u.txid,
      outputIndex: u.vout,
      script: bsv.Script.buildPublicKeyHashOut(wallet.addr).toHex(),
      satoshis: u.satoshis
    });
    inputSats += u.satoshis;
    usedOutpoints.push(u);
    if (inputSats > 400000) break;
  }

  // OP_FALSE OP_RETURN "CORNER" <image_data>
  const script = bsv.Script.buildSafeDataOut([PROTOCOL_PREFIX, imageBuf]);

  tx.addOutput(new bsv.Transaction.Output({ script, satoshis: 0 }));
  if (inputSats - 100 > 546) tx.change(wallet.addr);
  tx.sign(wallet.priv);

  const txSize = tx.serialize().length / 2;
  const fee = Math.ceil(txSize * SATS_PER_BYTE);

  // Rebuild with correct fee
  const tx2 = new bsv.Transaction();
  inputSats = 0;
  for (const u of usedOutpoints) {
    tx2.from({
      txId: u.txid,
      outputIndex: u.vout,
      script: bsv.Script.buildPublicKeyHashOut(wallet.addr).toHex(),
      satoshis: u.satoshis
    });
    inputSats += u.satoshis;
  }
  tx2.addOutput(new bsv.Transaction.Output({ script, satoshis: 0 }));
  const change = inputSats - fee;
  if (change >= 546) tx2.change(wallet.addr);
  tx2.sign(wallet.priv);

  markSpent(usedOutpoints);
  return { tx: tx2, fee, change, txSize: tx2.serialize().length / 2 };
}

// --- Broadcast ---
async function broadcast(txHex) {
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`${WoC_API}/tx/raw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txhex: txHex })
    });
    if (res.ok) {
      const text = await res.text();
      return text.trim().replace(/^"|"$/g, '').trim();
    }
    if (res.status === 429) {
      const wait = 2000 * (i + 1);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    const text = await res.text();
    throw new Error(`Broadcast failed: ${res.status} - ${text}`);
  }
  throw new Error('WoC rate limited after retries');
}

// --- Align image via Python ---
function alignImage(imgPath) {
  return new Promise((resolve, reject) => {
    const base = path.basename(imgPath, path.extname(imgPath));
    const alignedPath = path.join(TMP, base + '-aligned.png');

    // Convert HEIC first if needed
    const ext = path.extname(imgPath).toLowerCase();
    let actualPath = imgPath;
    let convertedJpg = null;

    if (ext === '.heic' || ext === '.HEIC') {
      convertedJpg = path.join(TMP, base + '-input.jpg');
      try {
        execSync(`sips -s format jpeg "${imgPath}" --out "${convertedJpg}"`, { timeout: 30000 });
        actualPath = convertedJpg;
      } catch (e) {
        return reject(new Error('HEIC conversion failed: ' + e.message));
      }
    }

    exec(
      `python3 "${ALIGN_SCRIPT}" "${actualPath}" -o "${alignedPath}" -v`,
      { cwd: path.dirname(ALIGN_SCRIPT), timeout: 120000 },
      (err, stdout, stderr) => {
        // Clean up converted jpg
        if (convertedJpg && fs.existsSync(convertedJpg)) {
          fs.unlinkSync(convertedJpg);
        }
        // Clean up detection viz
        const detectSrc = actualPath + '-corner-detection.png';
        if (fs.existsSync(detectSrc)) {
          fs.unlinkSync(detectSrc);
        }

        if (err) {
          return reject(new Error('Alignment failed: ' + (stderr || err.message)));
        }

        if (!fs.existsSync(alignedPath)) {
          return reject(new Error('Aligned image not created'));
        }

        // Parse stdout for confidence info
        const match = stdout.match(/conf=([\d.]+)/);
        const confidence = match ? parseFloat(match[1]) : null;
        const angleMatch = stdout.match(/angle=([-\d.]+)/);
        const angle = angleMatch ? parseFloat(angleMatch[1]) : null;

        resolve({ alignedPath, confidence, angle, stdout });
      }
    );
  });
}

// --- Upload aligned image onchain ---
async function uploadAligned(alignedPath, fileName) {
  const wallet = getWallet();
  const imageBuf = convertToJpeg(alignedPath);
  const hash = crypto.createHash('sha256').update(imageBuf).digest('hex');

  const utxos = await getUtxos(wallet.addr.toString());
  if (utxos.length === 0) {
    throw new Error('No UTXOs available');
  }

  const { tx, fee, change, txSize } = buildTx(imageBuf, wallet, utxos);
  const txid = await broadcast(tx.serialize());

  saveLedger({
    txid,
    file: fileName,
    hash,
    size: imageBuf.length,
    fee,
    txSize,
    uploadedAt: new Date().toISOString()
  });

  return { txid, hash, size: imageBuf.length, fee, txSize };
}

// ==== Routes ====

app.use(express.static(path.join(ROOT, 'public')));

// Multer for uploads
const storage = multer.diskStorage({
  destination: INBOX,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '';
    const base = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, base + ext);
  }
});
const upload = multer({ storage });

// Image cache for serving onchain images
const IMG_CACHE = path.join(ROOT, 'img-cache');
fs.mkdirSync(IMG_CACHE, { recursive: true });

// Serve aligned images from tmp
app.use('/aligned', express.static(TMP));

// Serve cached onchain images
app.use('/onchain', express.static(IMG_CACHE));

// API: process and upload image
app.post('/api/process', upload.single('image'), async (req, res) => {
  if (!req.file) return res.json({ error: 'No file' });

  const fileName = req.file.filename;
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  const inPath = req.file.path;

  try {
    // Step 1: Align
    const { alignedPath, confidence, angle, stdout } = await alignImage(inPath);

    // Clean up inbox file
    fs.unlink(inPath, () => {});

    // Step 2: Upload onchain
    const result = await uploadAligned(alignedPath, base + '-aligned.png');

    // Clean up aligned temp file
    fs.unlink(alignedPath, () => {});

    res.json({
      success: true,
      txid: result.txid,
      confidence,
      angle,
      size: result.size,
      fee: result.fee,
      hash: result.hash,
      wocUrl: `https://whatsonchain.com/tx/${result.txid}`,
    });
  } catch (e) {
    // Clean up
    fs.unlink(inPath, () => {});
    res.json({ error: e.message });
  }
});

// API: align only (no upload)
app.post('/api/align', upload.single('image'), async (req, res) => {
  if (!req.file) return res.json({ error: 'No file' });

  const fileName = req.file.filename;
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  const inPath = req.file.path;

  try {
    const { alignedPath, confidence, angle, stdout } = await alignImage(inPath);
    fs.unlink(inPath, () => {});

    res.json({
      success: true,
      alignedUrl: `/aligned/${base}-aligned.png`,
      confidence,
      angle,
      stdout,
    });
  } catch (e) {
    fs.unlink(inPath, () => {});
    res.json({ error: e.message });
  }
});

// API: upload already-aligned image
app.post('/api/upload', upload.single('image'), async (req, res) => {
  if (!req.file) return res.json({ error: 'No file' });

  const fileName = req.file.filename;
  const base = path.basename(fileName, path.extname(fileName));
  const inPath = req.file.path;

  try {
    const result = await uploadAligned(inPath, fileName);
    fs.unlink(inPath, () => {});

    res.json({
      success: true,
      txid: result.txid,
      size: result.size,
      fee: result.fee,
      hash: result.hash,
      wocUrl: `https://whatsonchain.com/tx/${result.txid}`,
    });
  } catch (e) {
    fs.unlink(inPath, () => {});
    res.json({ error: e.message });
  }
});

// API: list ledger
app.get('/api/ledger', (req, res) => {
  res.json(loadLedger());
});

// API: serve onchain image (fetch + cache from WoC)
app.get('/api/img/:txid', async (req, res) => {
  const { txid } = req.params;
  const cachePath = path.join(IMG_CACHE, txid + '.bin');

  if (fs.existsSync(cachePath)) {
    const buf = fs.readFileSync(cachePath);
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400');
    return res.send(buf);
  }

  try {
    const res2 = await fetch(`${WoC_API}/tx/${txid}/hex`);
    if (!res2.ok) return res.status(404).send('Not found');
    const txHex = await res2.text();
    const txBuf = Buffer.from(txHex.trim(), 'hex');

    // Parse TX outputs to find CORNER OP_RETURN
    let offset = 4;
    let vinCount = txBuf[offset]; offset++;
    if (vinCount > 0xfd) {
      if (vinCount === 0xfd) { vinCount = txBuf.readUInt16LE(offset); offset += 2; }
      else if (vinCount === 0xfe) { vinCount = txBuf.readUInt32LE(offset); offset += 4; }
    }
    for (let i = 0; i < vinCount; i++) {
      offset += 36;
      let scriptLen = txBuf[offset]; offset++;
      if (scriptLen > 0xfd) {
        if (scriptLen === 0xfd) { scriptLen = txBuf.readUInt16LE(offset); offset += 2; }
        else if (scriptLen === 0xfe) { scriptLen = txBuf.readUInt32LE(offset); offset += 4; }
      }
      offset += scriptLen + 4;
    }
    let voutCount = txBuf[offset]; offset++;
    if (voutCount > 0xfd) {
      if (voutCount === 0xfd) { voutCount = txBuf.readUInt16LE(offset); offset += 2; }
      else if (voutCount === 0xfe) { voutCount = txBuf.readUInt32LE(offset); offset += 4; }
    }
    for (let i = 0; i < voutCount; i++) {
      offset += 8;
      let scriptLen = txBuf[offset]; offset++;
      if (scriptLen > 0xfd) {
        if (scriptLen === 0xfd) { scriptLen = txBuf.readUInt16LE(offset); offset += 2; }
        else if (scriptLen === 0xfe) { scriptLen = txBuf.readUInt32LE(offset); offset += 4; }
      }
      const script = txBuf.slice(offset, offset + scriptLen);
      offset += scriptLen;

      if (script.length > 2 && script[0] === 0x00 && script[1] === 0x6a) {
        let s = 2;
        const pushes = [];
        while (s < script.length) {
          const op = script[s];
          if (op <= 0x4b) {
            pushes.push(script.slice(s + 1, s + 1 + op));
            s += 1 + op;
          } else if (op === 0x4c) {
            const len = script[s + 1];
            pushes.push(script.slice(s + 2, s + 2 + len));
            s += 2 + len;
          } else if (op === 0x4d) {
            const len = script.readUInt16LE(s + 1);
            pushes.push(script.slice(s + 3, s + 3 + len));
            s += 3 + len;
          } else if (op === 0x4e) {
            const len = script.readUInt32LE(s + 1);
            pushes.push(script.slice(s + 5, s + 5 + len));
            s += 5 + len;
          } else {
            break;
          }
        }
        if (pushes.length >= 2 && pushes[0].toString() === 'CORNER') {
          const imgBuf = pushes[1];
          fs.writeFileSync(cachePath, imgBuf);
          res.set('Content-Type', 'image/jpeg');
          res.set('Cache-Control', 'public, max-age=86400');
          return res.send(imgBuf);
        }
      }
    }
    res.status(404).send('Image not found in TX');
  } catch (e) {
    res.status(500).send('Error: ' + e.message);
  }
});

// Delete ledger entry
app.delete('/api/ledger/:txid', (req, res) => {
  const ledger = loadLedger().filter(e => e.txid !== req.params.txid);
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2));
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`CORNER Suite: http://localhost:${PORT}`);
  console.log(`  Wallet: ${getWallet().addr.toString()}`);
  console.log(`  Align: ${ALIGN_SCRIPT}`);
  console.log(`  Protocol: OP_FALSE OP_RETURN "CORNER" <image_data>`);
});
