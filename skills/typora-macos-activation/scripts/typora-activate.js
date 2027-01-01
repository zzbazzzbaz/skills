#!/usr/bin/env node
'use strict';

/**
 * Typora macOS offline activation helper.
 *
 * Commands:
 *   check
 *   apply   [--app <Typora.app>] [--email <email>] [--machine-code <base64>] [--dry-run] [--kill]
 *   token   [--machine-code <base64>] [--email <email>] [--app <Typora.app>]
 *   restore [--app <Typora.app>] [--kill]
 *
 * State directory: ~/.typora-macos-activation
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_APP = '/Applications/Typora.app';
const STATE_DIR = path.join(os.homedir(), '.typora-macos-activation');
const BACKUP_DIR = path.join(STATE_DIR, 'backups');
const PRIVATE_KEY_PATH = path.join(STATE_DIR, 'private.pem');
const PUBLIC_KEY_PATH = path.join(STATE_DIR, 'public.pem');
const LAST_TOKEN_PATH = path.join(STATE_DIR, 'last-token.txt');
const LAST_ACTIVATION_PATH = path.join(STATE_DIR, 'last-activation.json');

const TYPORA_SUPPORT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'abnerworks.Typora');
const OLD_FINGERPRINT = '47DEQpj8HB';

const ORIGINAL_DOMAINS = ['https://store.typora.io', 'https://dian.typora.com.cn'];
const REDIRECT_URL = 'https://127.0.0.1';

// Typora 1.14.18 (and nearby versions) embedded public key.
const KNOWN_ORIGINAL_PUBKEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA7nVoGCHqIMJyqgALEUrc
5JJhap0+HtJqzPE04pz4y+nrOmY7/12f3HvZyyoRsxKdXTZbO0wEHFIh0cRqsuaJ
PyaOOPbA0BsalofIAY3mRhQQ3vSf+rn3g+w0S+udWmKV9DnmJlpWqizFajU4T/E4
5ZgMNcXt3E1ips32rdbTR0Nnen9PVITvrbJ3l6CI2BFBImZQZ2P8N+LsqfJsqyVV
wDkt3mHAVxV7FZbfYWG+8FDSuKQHaCmvgAtChx9hwl3J6RekkqDVa6GIV13D23LS
qdk0Jb521wFJi/V6QAK6SLBiby5gYN6zQQ5RQpjXtR53MwzTdiAzGEuKdOtrY2Me
DwIDAQAB
-----END PUBLIC KEY-----`;

const LICENSE_FIELD = 'Cracked_By_DreamNya&Letr';
const LICENSE_TYPE = 'DreamNya';

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function run(cmd, args = [], options = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    ...options,
    stdio: options.input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe']
  });
  return {
    status: res.status === null ? -1 : res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error
  };
}

function runChecked(cmd, args, options = {}, label = null) {
  const res = run(cmd, args, options);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || (res.error && res.error.message) || '').trim();
    throw new Error(`${label || `${cmd} ${args.join(' ')}`} 失败${detail ? `：${detail}` : ''}`);
  }
  return res;
}

function ensureDir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, ...(mode ? { mode } : {}) });
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function normalizePem(pem) {
  const body = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, '');
  const lines = [];
  for (let i = 0; i < body.length; i += 64) lines.push(body.slice(i, i + 64));
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

function psSingleQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// App / host info
// ---------------------------------------------------------------------------

function assertApp(appPath) {
  const binPath = path.join(appPath, 'Contents', 'MacOS', 'Typora');
  if (!fs.existsSync(binPath)) {
    throw new Error(`找不到 Typora 主二进制：${binPath}`);
  }
  return binPath;
}

function getAppVersion(appPath) {
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const res = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', plist]);
  if (res.status !== 0) return 'unknown';
  return res.stdout.trim();
}

function isTyporaRunning() {
  const res = run('/usr/bin/pgrep', ['-x', 'Typora']);
  return res.status === 0 && res.stdout.trim().length > 0;
}

function stopTyporaIfAllowed(opts) {
  if (!isTyporaRunning()) return;
  if (!opts.kill) {
    throw new Error('Typora 正在运行，请先手动退出 Typora（或加 --kill 让脚本结束它）');
  }
  run('/usr/bin/killall', ['Typora']);
  // give the app a moment to close
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isTyporaRunning()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  if (isTyporaRunning()) {
    throw new Error('无法结束 Typora 进程，请手动退出后重试');
  }
}

function getIOPlatformUUID() {
  const res = run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
  if (res.status === 0) {
    const m = res.stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
    if (m) return m[1];
  }
  // Fallback for unusual environments
  const res2 = run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice', '-d', '2']);
  const m2 = res2.stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
  if (m2) return m2[1];
  throw new Error('无法从 IOPlatformExpertDevice 读取 IOPlatformUUID');
}

function getComputerName() {
  const res = run('/usr/sbin/scutil', ['--get', 'ComputerName']);
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return os.hostname().replace(/\.local$/, '');
}

function makeFingerprint(uuid) {
  const raw = crypto.createHash('sha256').update(uuid, 'utf8').digest('base64').slice(0, 10);
  return raw.replace(/[/=+-]/g, 'a');
}

function computeMachineCode(appPath) {
  const version = getAppVersion(appPath);
  const uuid = getIOPlatformUUID();
  const fingerprint = makeFingerprint(uuid);
  const label = `${getComputerName()} | ${os.userInfo().username} | macOS`;
  const obj = {
    v: `macOS|${version}`,
    i: fingerprint,
    l: label
  };
  const machineCode = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  return { machineCode, obj, version, fingerprint, uuid };
}

function decodeMachineCode(machineCode) {
  if (!machineCode || typeof machineCode !== 'string') {
    throw new Error('Machine Code 为空');
  }
  let text;
  try {
    text = Buffer.from(machineCode.trim(), 'base64').toString('utf8');
  } catch (e) {
    throw new Error(`Machine Code 不是合法 Base64：${e.message}`);
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`Machine Code 解码后不是 JSON：${text.slice(0, 120)}`);
  }
  for (const k of ['v', 'i', 'l']) {
    if (!(k in obj)) throw new Error(`Machine Code JSON 缺少字段 ${k}`);
  }
  return obj;
}

function machineCodeFromObj(mc) {
  return Buffer.from(JSON.stringify({ v: mc.v, i: mc.i, l: mc.l }), 'utf8').toString('base64');
}

// ---------------------------------------------------------------------------
// Binary analysis / patch
// ---------------------------------------------------------------------------

function findPemBlocks(buf) {
  const text = buf.toString('latin1');
  const re = /-----BEGIN PUBLIC KEY-----\n(?:[A-Za-z0-9+/=]+\n)+-----END PUBLIC KEY-----/g;
  const groups = new Map();
  let m;
  while ((m = re.exec(text)) !== null) {
    const block = m[0];
    let g = groups.get(block);
    if (!g) {
      g = { block, indices: [], length: Buffer.byteLength(block, 'latin1') };
      groups.set(block, g);
    }
    g.indices.push(m.index);
  }
  return [...groups.values()];
}

function findAllIndices(buf, needle) {
  const out = [];
  let off = 0;
  while (true) {
    const idx = buf.indexOf(needle, off);
    if (idx === -1) break;
    out.push(idx);
    off = idx + needle.length;
  }
  return out;
}

function countOccurrences(buf, needle) {
  return findAllIndices(buf, Buffer.from(needle, 'utf8')).length;
}

function loadStateInfo() {
  const hasPrivate = fs.existsSync(PRIVATE_KEY_PATH);
  const hasPublic = fs.existsSync(PUBLIC_KEY_PATH);
  let publicPem = null;
  if (hasPrivate) {
    try {
      const priv = crypto.createPrivateKey(fs.readFileSync(PRIVATE_KEY_PATH, 'utf8'));
      publicPem = normalizePem(crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' }).toString());
    } catch (e) {
      publicPem = null;
    }
  }
  return { hasPrivate, hasPublic, publicPem };
}

function analyzeBinary(appPath) {
  const binPath = assertApp(appPath);
  const buf = fs.readFileSync(binPath);
  const pemGroups = findPemBlocks(buf);
  const state = loadStateInfo();

  const official = pemGroups.find((g) => g.block === KNOWN_ORIGINAL_PUBKEY) || null;
  const ours = state.publicPem ? pemGroups.find((g) => g.block === state.publicPem) || null : null;

  const domainCounts = {};
  for (const d of ORIGINAL_DOMAINS) domainCounts[d] = countOccurrences(buf, d);
  const redirectCount = countOccurrences(buf, REDIRECT_URL);

  let verdict;
  if (ours && !official) {
    verdict = '本工具已 patch';
  } else if (official) {
    verdict = '官方原版（未 patch）';
  } else if (pemGroups.length === 0) {
    verdict = '未知：未找到 PEM 公钥';
  } else {
    verdict = '未知：二进制被其他工具修改过或版本结构变化';
  }

  return { binPath, buf, pemGroups, official, ours, domainCounts, redirectCount, state, verdict };
}

function loadOrCreateKeyPair() {
  ensureDir(STATE_DIR, 0o700);
  if (fs.existsSync(PRIVATE_KEY_PATH)) {
    let privatePem;
    try {
      privatePem = fs.readFileSync(PRIVATE_KEY_PATH, 'utf8');
    } catch (e) {
      throw new Error(`无法读取已有私钥 ${PRIVATE_KEY_PATH}：${e.message}`);
    }
    const privateKey = crypto.createPrivateKey(privatePem);
    const publicPem = normalizePem(
      crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString()
    );
    fs.writeFileSync(PUBLIC_KEY_PATH, publicPem + '\n');
    return { privateKey, publicPem, created: false };
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  fs.writeFileSync(PRIVATE_KEY_PATH, privateKey, { mode: 0o600 });
  fs.chmodSync(PRIVATE_KEY_PATH, 0o600);
  const publicPem = normalizePem(publicKey);
  fs.writeFileSync(PUBLIC_KEY_PATH, publicPem + '\n');
  return { privateKey: crypto.createPrivateKey(privateKey), publicPem, created: true };
}

function replacePemBlocks(buf, officialBlock, newBlock) {
  const from = Buffer.from(officialBlock, 'utf8');
  const to = Buffer.from(newBlock, 'utf8');
  if (from.length !== to.length) {
    throw new Error(`公钥长度不一致：官方 ${from.length} 字节，新公钥 ${to.length} 字节，无法原地替换`);
  }
  const indices = findAllIndices(buf, from);
  for (const idx of indices) to.copy(buf, idx);
  return indices.length;
}

function replaceUrlPadded(buf, fromUrl, toUrl) {
  const from = Buffer.from(fromUrl, 'utf8');
  const to = Buffer.from(toUrl, 'utf8');
  if (to.length > from.length) {
    throw new Error(`URL 替换后变长：${toUrl} (${to.length}) > ${fromUrl} (${from.length})`);
  }
  const padded = Buffer.alloc(from.length, 0);
  to.copy(padded, 0);
  const indices = findAllIndices(buf, from);
  for (const idx of indices) padded.copy(buf, idx);
  return indices.length;
}

function backupApp(appPath, version) {
  ensureDir(STATE_DIR, 0o700);
  ensureDir(BACKUP_DIR);
  const ts = timestamp();
  let backupPath = path.join(BACKUP_DIR, `Typora-${version}-${ts}.app`);
  let n = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = path.join(BACKUP_DIR, `Typora-${version}-${ts}-${n}.app`);
    n++;
  }
  runChecked('/usr/bin/ditto', [appPath, backupPath], {}, '备份 Typora.app');
  return backupPath;
}

function relinkApp(appPath) {
  const sign = run('/usr/bin/codesign', ['--force', '--deep', '-s', '-', appPath]);
  if (sign.status !== 0) {
    const detail = (sign.stderr || sign.stdout || '').trim();
    throw new Error(`codesign 重签失败：${detail}`);
  }
  const verify = run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath]);
  const xattr = run('/usr/bin/xattr', ['-cr', appPath]);
  return {
    verified: verify.status === 0,
    verifyDetail: (verify.stderr || verify.stdout || '').trim(),
    xattrDetail: (xattr.stderr || xattr.stdout || '').trim()
  };
}

// ---------------------------------------------------------------------------
// Token generation
// ---------------------------------------------------------------------------

function formatNowDate() {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  return `${mm}/${dd}/${now.getFullYear()}`;
}

function generateToken(machineCode, email, privateKey) {
  const mc = decodeMachineCode(machineCode);
  const entity = {
    deviceId: mc.l,
    fingerprint: mc.i,
    email,
    license: LICENSE_FIELD,
    version: mc.v,
    date: formatNowDate(),
    type: LICENSE_TYPE
  };

  const licenseJSON = JSON.stringify(entity);
  const jsonBase64 = Buffer.from(licenseJSON, 'utf8').toString('base64');

  // The JS layer decodes with window.atob(), which yields a Latin1 string.
  // Native receives that string; sign over exactly the same values.
  const atobResult = Buffer.from(jsonBase64, 'base64').toString('latin1');
  const parsed = JSON.parse(atobResult);
  const skipKeys = new Set(['sig', 'oldSig', 'oldFinger']);
  const sortedKeys = Object.keys(parsed).filter((k) => !skipKeys.has(k)).sort();
  const dataToSign = sortedKeys.map((k) => String(parsed[k])).join('');

  const signature = crypto.sign('SHA256', Buffer.from(dataToSign, 'utf8'), {
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PADDING
  });

  // Self verification with the derived public key.
  const publicKey = crypto.createPublicKey(privateKey);
  const ok = crypto.verify(
    'SHA256',
    Buffer.from(dataToSign, 'utf8'),
    { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    signature
  );
  if (!ok) throw new Error('Token 签名自检失败');

  const token = `+${jsonBase64}|${signature.toString('base64')}#`;
  return { token, entity, dataToSign };
}

function copyToClipboard(text) {
  const res = run('/usr/bin/pbcopy', [], { input: text });
  return res.status === 0;
}

function saveActivationArtifacts(machineCode, entity, token) {
  ensureDir(STATE_DIR, 0o700);
  fs.writeFileSync(LAST_TOKEN_PATH, token + '\n');
  fs.writeFileSync(
    LAST_ACTIVATION_PATH,
    JSON.stringify({ savedAt: new Date().toISOString(), machineCode, entity, token }, null, 2) + '\n'
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`Typora macOS 离线激活工具

用法:
  node typora-activate.js check
  node typora-activate.js apply   [--app <Typora.app>] [--email <email>] [--machine-code <base64>] [--dry-run] [--kill]
  node typora-activate.js token   [--machine-code <base64>] [--email <email>] [--app <Typora.app>]
  node typora-activate.js restore [--app <Typora.app>] [--kill]

状态目录: ${STATE_DIR}`);
}

function cmdCheck(opts) {
  const appPath = opts.app || DEFAULT_APP;
  const info = analyzeBinary(appPath);
  const mc = computeMachineCode(appPath);
  const version = getAppVersion(appPath);

  console.log('=== Typora 状态检查 ===');
  console.log(`App 路径: ${appPath}`);
  console.log(`版本: ${version}`);
  console.log(`系统: ${process.platform} ${os.arch()}`);
  console.log(`Typora 运行中: ${isTyporaRunning() ? '是' : '否'}`);
  console.log(`二进制: ${info.binPath} (${info.buf.length} bytes)`);
  console.log(`判定: ${info.verdict}`);

  console.log('\nPEM 公钥块:');
  if (info.pemGroups.length === 0) {
    console.log('  (无)');
  } else {
    for (const g of info.pemGroups) {
      let label = '其他公钥';
      if (g.block === KNOWN_ORIGINAL_PUBKEY) label = '官方公钥（已知 1.14.18）';
      else if (info.state.publicPem && g.block === info.state.publicPem) label = '本工具公钥';
      console.log(`  - ${label} | 长度 ${g.length} | 出现 ${g.indices.length} 次`);
    }
  }

  console.log('\n许可证域名出现次数:');
  for (const d of ORIGINAL_DOMAINS) console.log(`  - ${d}: ${info.domainCounts[d]}`);
  console.log(`  - ${REDIRECT_URL}: ${info.redirectCount}`);

  console.log('\n本机 Machine Code:');
  console.log(`  ${mc.machineCode}`);
  console.log(`  解码: ${JSON.stringify(mc.obj)}`);

  console.log('\n本地状态:');
  console.log(`  状态目录: ${STATE_DIR} (${fs.existsSync(STATE_DIR) ? '存在' : '不存在'})`);
  console.log(`  私钥: ${info.state.hasPrivate ? PRIVATE_KEY_PATH : '(未创建)'}`);
  if (fs.existsSync(BACKUP_DIR)) {
    const backups = fs.readdirSync(BACKUP_DIR).filter((x) => /^Typora-.*\.app$/.test(x)).sort();
    console.log(`  官方备份: ${backups.length ? backups.join(', ') : '(无)'}`);
  } else {
    console.log('  官方备份: (无)');
  }

  const recordNames = [`.${mc.fingerprint}`, `.${OLD_FINGERPRINT}`];
  console.log('\n许可记录文件:');
  let foundRecord = false;
  for (const name of recordNames) {
    const p = path.join(TYPORA_SUPPORT_DIR, name);
    if (fs.existsSync(p)) {
      const st = fs.statSync(p);
      console.log(`  - ${p} (${st.size} bytes, ${st.mtime.toISOString()})`);
      foundRecord = true;
    }
  }
  if (!foundRecord) console.log('  (未找到)');
}

function cmdApply(opts) {
  const appPath = opts.app || DEFAULT_APP;
  const binPath = assertApp(appPath);
  const version = getAppVersion(appPath);
  const email = opts.email || `${os.userInfo().username}@example.com`;

  const info = analyzeBinary(appPath);
  const computed = computeMachineCode(appPath);
  const machineCode = opts.machineCode ? opts.machineCode.trim() : computed.machineCode;
  const mcObj = decodeMachineCode(machineCode);

  // Already patched with the key in our state dir -> only regenerate token.
  const alreadyPatched =
    info.ours && info.pemGroups.every((g) => g.block !== KNOWN_ORIGINAL_PUBKEY) &&
    Object.values(info.domainCounts).every((c) => c === 0);

  let officialGroup = info.official;
  if (!officialGroup && !alreadyPatched) {
    const hasOfficialDomain = Object.values(info.domainCounts).some((c) => c > 0);
    if (hasOfficialDomain && info.pemGroups.length === 1) {
      officialGroup = info.pemGroups[0];
    }
  }

  if (!alreadyPatched && !officialGroup) {
    throw new Error(
      `无法在二进制中识别官方公钥。判定：${info.verdict}。` +
      `如果二进制已被其他工具修改，请先 restore 或重新安装官方 Typora；如果 Typora 更新了公钥，请参考 references/principle.md 重新定位。`
    );
  }

  if (opts.dryRun) {
    console.log('=== DRY RUN（不会修改任何文件）===');
    console.log(`App: ${appPath} (版本 ${version})`);
    console.log(`当前判定: ${info.verdict}`);
    if (alreadyPatched) {
      console.log('二进制已经是本工具 patch 过的状态，无需再次修改。');
    } else {
      console.log(`将备份到: ${BACKUP_DIR}/Typora-${version}-<timestamp>.app`);
      console.log(`将替换公钥块: ${officialGroup.length} 字节 / 出现 ${officialGroup.indices.length} 次`);
      for (const d of ORIGINAL_DOMAINS) {
        console.log(`将替换域名: ${d} -> ${REDIRECT_URL}（出现 ${info.domainCounts[d]} 次）`);
      }
      console.log('将执行 codesign --force --deep -s - 和 xattr -cr');
    }
    console.log(`Machine Code (${opts.machineCode ? '来自参数' : '自动计算'}): ${machineCode}`);
    console.log(`解码: ${JSON.stringify(mcObj)}`);
    if (info.state.hasPrivate) {
      const privateKey = crypto.createPrivateKey(fs.readFileSync(PRIVATE_KEY_PATH, 'utf8'));
      const { token } = generateToken(machineCode, email, privateKey);
      console.log(`\nActivation Token（dry-run 预览，未写入状态目录）:\n${token}`);
    } else {
      console.log('\n状态目录中还没有私钥，dry-run 不生成 Token。');
    }
    return;
  }

  let backupPath = null;
  let patchSummary = '';

  if (!alreadyPatched) {
    stopTyporaIfAllowed(opts);
    const { privateKey, publicPem, created } = loadOrCreateKeyPair();
    const newKeyBuf = Buffer.from(publicPem, 'utf8');
    const officialBuf = Buffer.from(officialGroup.block, 'utf8');
    if (newKeyBuf.length !== officialBuf.length) {
      throw new Error(`新公钥长度 (${newKeyBuf.length}) 与官方公钥 (${officialBuf.length}) 不同，无法原地替换`);
    }

    backupPath = backupApp(appPath, version);

    const out = Buffer.from(info.buf);
    const keyCount = replacePemBlocks(out, officialGroup.block, publicPem);
    const urlCounts = {};
    for (const d of ORIGINAL_DOMAINS) {
      urlCounts[d] = replaceUrlPadded(out, d, REDIRECT_URL);
    }
    for (const d of ORIGINAL_DOMAINS) {
      if (urlCounts[d] === 0) {
        console.log(`⚠️  未在二进制中找到域名 ${d}，该版本可能更换了续期地址；请按 references/principle.md 检查。`);
      }
    }

    const mode = fs.statSync(binPath).mode;
    fs.writeFileSync(binPath, out);
    fs.chmodSync(binPath, mode);

    let signResult;
    try {
      signResult = relinkApp(appPath);
    } catch (e) {
      // Best effort restore of the binary to keep the app launchable.
      try {
        fs.writeFileSync(binPath, info.buf);
        fs.chmodSync(binPath, mode);
        run('/usr/bin/codesign', ['--force', '--deep', '-s', '-', appPath]);
      } catch (_) {}
      throw new Error(`${e.message}\n原始应用备份在: ${backupPath}`);
    }

    patchSummary =
      `公钥替换 ${keyCount} 处；` +
      ORIGINAL_DOMAINS.map((d) => `${d}: ${urlCounts[d]} 处`).join('；') +
      `；重签${signResult.verified ? '并校验通过' : '完成（校验有警告）'}；quarantine 已清除` +
      (created ? '；已生成新密钥对' : '；复用已有密钥对');
    console.log(`✅ 已 patch Typora ${version}`);
    console.log(`   备份: ${backupPath}`);
    console.log(`   ${patchSummary}`);
    if (signResult.verifyDetail) console.log(`   codesign: ${signResult.verifyDetail}`);
  } else {
    console.log('ℹ️  二进制已经是本工具 patch 过的状态，跳过修改，仅重新生成 Token。');
  }

  const privateKey = crypto.createPrivateKey(fs.readFileSync(PRIVATE_KEY_PATH, 'utf8'));
  const { token, entity } = generateToken(machineCode, email, privateKey);
  saveActivationArtifacts(machineCode, entity, token);
  const copied = copyToClipboard(token);

  console.log('\nMachine Code:');
  console.log(`  ${machineCode}`);
  console.log(`  ${JSON.stringify(mcObj)}`);
  console.log('\nActivation Token:');
  console.log(token);
  console.log(copied ? '\n（Token 已复制到剪贴板）' : '\n（未能写入剪贴板，请手动复制上面的 Token）');
  console.log('\n下一步:');
  console.log('  1. 打开 Typora → 菜单 Typora / Help → 我的许可证… / My License…');
  console.log('  2. 点击「输入序列号 / Enter Serial Number」→「离线激活 / Offline Activation」');
  console.log('  3. 将 Activation Token 粘贴到输入框并点击「激活 / Activate」');
  console.log('  4. 看到「Typora 已激活」即成功');
  console.log(`\nToken 已保存到: ${LAST_TOKEN_PATH}`);
}

function cmdToken(opts) {
  const appPath = opts.app || DEFAULT_APP;
  const email = opts.email || `${os.userInfo().username}@example.com`;
  if (!fs.existsSync(PRIVATE_KEY_PATH)) {
    throw new Error(`找不到私钥 ${PRIVATE_KEY_PATH}，请先运行 apply`);
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(PRIVATE_KEY_PATH, 'utf8'));
  let machineCode;
  if (opts.machineCode) {
    machineCode = opts.machineCode.trim();
  } else {
    machineCode = computeMachineCode(appPath).machineCode;
  }
  const mcObj = decodeMachineCode(machineCode);
  const { token, entity } = generateToken(machineCode, email, privateKey);
  saveActivationArtifacts(machineCode, entity, token);
  const copied = copyToClipboard(token);

  console.log('Machine Code:');
  console.log(`  ${machineCode}`);
  console.log(`  ${JSON.stringify(mcObj)}`);
  console.log('\nActivation Token:');
  console.log(token);
  console.log(copied ? '\n（Token 已复制到剪贴板）' : '\n（未能写入剪贴板，请手动复制上面的 Token）');
}

function cmdRestore(opts) {
  const appPath = opts.app || DEFAULT_APP;
  if (!fs.existsSync(appPath)) {
    throw new Error(`找不到 App：${appPath}`);
  }
  stopTyporaIfAllowed(opts);

  if (!fs.existsSync(BACKUP_DIR)) {
    throw new Error(`没有备份目录：${BACKUP_DIR}`);
  }
  const candidates = fs
    .readdirSync(BACKUP_DIR)
    .filter((x) => /^Typora-.*\.app$/.test(x))
    .map((x) => {
      const p = path.join(BACKUP_DIR, x);
      return { name: x, path: p, mtime: fs.statSync(p).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  if (candidates.length === 0) {
    throw new Error(`没有可用的官方 Typora.app 备份（${BACKUP_DIR}）`);
  }
  const latest = candidates[0];
  const ts = timestamp();
  const patchedPath = path.join(BACKUP_DIR, `patched-${ts}.app`);

  // Move current (patched) app out of the way, then restore the backup.
  try {
    fs.renameSync(appPath, patchedPath);
  } catch (e) {
    // Cross-device fallback: copy current out, then remove app path.
    runChecked('/usr/bin/ditto', [appPath, patchedPath], {}, '备份当前 Typora.app');
    fs.rmSync(appPath, { recursive: true, force: true });
  }
  runChecked('/usr/bin/ditto', [latest.path, appPath], {}, '恢复原始 Typora.app');
  run('/usr/bin/xattr', ['-cr', appPath]);

  // Move license records aside so the restored app starts unactivated.
  let mc = null;
  try {
    mc = computeMachineCode(appPath);
  } catch (_) {}
  const licenseBackupDir = path.join(STATE_DIR, `license-backup-${ts}`);
  ensureDir(licenseBackupDir, 0o700);
  const names = new Set([`.${OLD_FINGERPRINT}`]);
  if (mc) names.add(`.${mc.fingerprint}`);
  const moved = [];
  for (const name of names) {
    const p = path.join(TYPORA_SUPPORT_DIR, name);
    if (fs.existsSync(p)) {
      try {
        const dest = path.join(licenseBackupDir, name);
        fs.renameSync(p, dest);
        moved.push(dest);
      } catch (_) {}
    }
  }

  console.log(`✅ 已恢复官方 Typora.app`);
  console.log(`   来源备份: ${latest.path}`);
  console.log(`   patch 版本已移到: ${patchedPath}`);
  if (moved.length) {
    console.log('   已移走许可记录:');
    for (const m of moved) console.log(`     - ${m}`);
  }
  console.log('\n重新打开 Typora 后应恢复未激活/试用状态。');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--kill') opts.kill = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key, val;
      if (eq !== -1) {
        key = a.slice(2, eq);
        val = a.slice(eq + 1);
      } else {
        key = a.slice(2);
        val = args[++i];
      }
      if (val === undefined) throw new Error(`参数 --${key} 缺少值`);
      if (key === 'app') opts.app = val;
      else if (key === 'email') opts.email = val;
      else if (key === 'machine-code') opts.machineCode = val;
      else throw new Error(`未知参数 --${key}`);
    } else {
      positional.push(a);
    }
  }
  return { command: positional[0], opts };
}

function main() {
  const { command, opts } = parseArgs(process.argv);
  if (opts.help || !command) {
    printUsage();
    return;
  }

  switch (command) {
    case 'check':
      cmdCheck(opts);
      break;
    case 'apply':
      cmdApply(opts);
      break;
    case 'token':
      cmdToken(opts);
      break;
    case 'restore':
      cmdRestore(opts);
      break;
    default:
      printUsage();
      throw new Error(`未知命令: ${command}`);
  }
}

try {
  main();
} catch (e) {
  console.error(`❌ ${e.message}`);
  process.exit(1);
}
