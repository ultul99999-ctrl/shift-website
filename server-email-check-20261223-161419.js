// 工廠排班：Node 內建 http、無外部套件
// 有 DATABASE_URL（Neon Postgres）就存雲端資料表 shift_state，重新部署／重啟不清空；沒有就存本機 data.json（僅測試）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '');
if (!ADMIN_PASSWORD) console.log('警告：未設定管理員密碼（ADMIN_PASSWORD），總管理功能停用，無法開通公司');
const DATABASE_URL = process.env.DATABASE_URL || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
const NOTIFY_TO_EMAIL = process.env.NOTIFY_TO_EMAIL || '';
const SITE_URL = process.env.SITE_URL || 'https://shift-website.onrender.com';
if (!RESEND_API_KEY) console.log('提醒：未設定寄信金鑰（RESEND_API_KEY），不會寄通知信');
const DATA_FILE = path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'public', 'index.html');

const PWA_FILES = { '/manifest.webmanifest': 'application/manifest+json; charset=utf-8', '/sw.js': 'text/javascript; charset=utf-8', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png'};
function servePwa(req, res, pathname) {
const type = PWA_FILES[pathname];
if (!type || req.method!== 'GET') return false;
try {
const data = fs.readFileSync(path.join(__dirname, 'public', pathname.slice(1)));
res.writeHead(200, { 'Content-Type': type, 'Cache-Control': pathname === '/sw.js'? 'no-cache': 'public, max-age=86400'});
res.end(data);
} catch { res.writeHead(404); res.end('not found');}
return true;
}

let root = { companies: [], sessions: {}, adminSessions: {}, resetRequests: [], visits: { since: null, days: {}}, maintenanceUntil: null};
const id = () => crypto.randomBytes(8).toString('hex');
function defaultShifts(){return [
{id:'early',name:'早班',color:'#f5c542',hours:8,start:'08:00',end:'17:00'},
{id:'mid',name:'中班',color:'#8fd0ff',hours:8,start:'16:00',end:'00:00'},
{id:'night',name:'晚班',color:'#c39bff',hours:8,start:'00:00',end:'08:00'}];}
function normalize() {
if (!Array.isArray(root.companies)) root.companies = [];
if (!root.sessions || typeof root.sessions!== 'object') root.sessions = {};
if (!root.adminSessions || typeof root.adminSessions!== 'object') root.adminSessions = {};
if (!Array.isArray(root.resetRequests)) root.resetRequests = [];
if (!root.visits || typeof root.visits!== 'object') root.visits = { since: null, days: {}};
if (!root.visits.days || typeof root.visits.days!== 'object') root.visits.days = {};
root.companies.forEach(c => {
if (!c.status) c.status = 'pending';
if (!Array.isArray(c.users)) c.users = [];
if (!Array.isArray(c.employees)) c.employees = [];
if (!Array.isArray(c.shiftTypes) || !c.shiftTypes.length) c.shiftTypes = defaultShifts();
if (!c.assignments || typeof c.assignments !== 'object') c.assignments = {};
if (!Array.isArray(c.overtime)) c.overtime = [];
});
}
function loadFile() {
try { root = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));} catch { root = { companies: [], sessions: {}, adminSessions: {}, resetRequests: [], visits: { since: null, days: {}}};}
normalize();
}
async function neonQuery(query, params) {
const host = new URL(DATABASE_URL).hostname;
const apiHost = 'api.' + host.split('.').slice(1).join('.');
const r = await fetch(`https://${apiHost}/sql`, {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': DATABASE_URL},
body: JSON.stringify({ query, params: params || []})
});
const d = await r.json().catch(() => ({}));
if (!r.ok) throw new Error('資料庫錯誤：' + (d.message || r.status));
return d.rows || [];
}
let saveTimer = null, saveWriting = false, savePending = false;
async function writeToDb() {
if (saveWriting) { savePending = true; return;}
saveWriting = true;
try {
await neonQuery(
`INSERT INTO shift_state (id, data, updated_at) VALUES (1, $1::jsonb, now())
ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
[JSON.stringify(root)]);
} catch (e) {
console.error('存入資料庫失敗，稍後重試：', e.message);
savePending = true;
setTimeout(() => { if (savePending) { savePending = false; writeToDb();}}, 5000);
} finally {
saveWriting = false;
if (savePending) { savePending = false; writeToDb();}
}
}
function save() {
try {
const tmp = DATA_FILE + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(root, null, 2));
fs.renameSync(tmp, DATA_FILE);
} catch {}
if (!DATABASE_URL) return;
clearTimeout(saveTimer);
saveTimer = setTimeout(writeToDb, 200);
}
async function initStorage() {
if (!DATABASE_URL) {
loadFile(); save();
console.log('儲存模式：本機檔案 data.json（未設定 DATABASE_URL，僅供測試）');
return;
}
let lastErr;
for (let i = 0; i < 5; i++) {
try {
await neonQuery('CREATE TABLE IF NOT EXISTS shift_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
const rows = await neonQuery('SELECT data FROM shift_state WHERE id = 1');
if (rows.length && rows[0].data) { root = rows[0].data; normalize(); console.log('儲存模式：雲端資料庫，已載入既有資料');}
else { loadFile(); console.log('儲存模式：雲端資料庫，第一次建立');}
await writeToDb();
return;
} catch (e) {
lastErr = e;
console.error(`連接資料庫失敗（第 ${i + 1} 次）：`, e.message);
await new Promise(r => setTimeout(r, 2000 * (i + 1)));
}
}
console.error('無法連接資料庫，停止啟動以保護資料：', lastErr && lastErr.message);
process.exit(1);
}
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex');}
function setPw(u, pw) { u.salt = crypto.randomBytes(16).toString('hex'); u.passHash = hashPw(pw, u.salt);}
function checkPw(u, pw) {
if (!u.salt ||!u.passHash) return false;
const h = Buffer.from(hashPw(pw, u.salt), 'hex'), s = Buffer.from(u.passHash, 'hex');
return h.length === s.length && crypto.timingSafeEqual(h, s);
}
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;
const normEmail = v => String(v || '').trim().toLowerCase();
// 一次性信箱網域（含其子網域）；live.com 是正常信箱，只有 email.live 才擋
const DISPOSABLE_EMAIL_DOMAINS = ['email.live', 'mailinator.com', 'yopmail.com', 'dispostable.com', 'getnada.com', 'maildrop.cc', 'sharklasers.com', 'fakeinbox.com', 'mohmal.com', 'inboxkitten.com', 'minuteinbox.com', 'emailondeck.com', 'spamgourmet.com', 'mytemp.email', 'tempmailo.com', 'discard.email', 'mailnesia.com', 'sogetthis.com', 'nada.email', '33mail.com'];
// 一次性信箱網域名稱（任何尾碼都擋，例如 tempmail.*、temp-mail.*，子網域也擋）
const DISPOSABLE_EMAIL_NAMES = ['tempmail', 'temp-mail', '10minutemail', 'guerrillamail', 'throwaway', 'trashmail', 'tempinbox', 'burnermail', 'tmpmail'];
function emailError(v) {
const email = normEmail(v);
if (!email || email.length > 254 || !EMAIL_RE.test(email)) return '請填正確的信箱';
const parts = email.split('@');
const local = parts[0], domain = parts[1];
if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return '請填正確的信箱';
const labels = domain.split('.');
if (DISPOSABLE_EMAIL_DOMAINS.some(d => domain === d || domain.endsWith('.' + d)) || labels.some(l => DISPOSABLE_EMAIL_NAMES.includes(l))) return '不接受一次性信箱，請用正常信箱註冊';
return '';
}
function sendJson(res, code, obj, headers) {
res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8'}, headers || {}));
res.end(JSON.stringify(obj));
}
function readBody(req) {
return new Promise(resolve => {
let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy();});
req.on('end', () => { try { resolve(JSON.parse(b || '{}'));} catch { resolve({});}});
});
}
function isAdminReq(req) {
if (!ADMIN_PASSWORD) return false;
const m = /(?:^|;\s*)asid=([a-f0-9]+)/.exec(req.headers.cookie || '');
return!!(m && root.adminSessions[m[1]]);
}
function checkAdminPw(pw) {
if (!ADMIN_PASSWORD) return false;
const a = crypto.createHash('sha256').update(String(pw || '')).digest();
const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
return crypto.timingSafeEqual(a, b);
}
function sessionInfo(req) {
const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
if (!m) return null;
const s = root.sessions[m[1]];
if (!s) return null;
const company = root.companies.find(c => c.id === s.companyId);
if (!company) return null;
const user = company.users.find(u => u.id === s.userId);
if (!user) return null;
return { company, user};
}
function startSession(res, company, user) {
const sid = crypto.randomBytes(24).toString('hex');
root.sessions[sid] = { companyId: company.id, userId: user.id}; save();
return { 'Set-Cookie': `sid=${sid}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 180}; SameSite=Lax`};
}
// 台灣時間
function taipeiNow() {
const d = new Date(Date.now() + 8 * 3600e3);
return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 19), hm: d.toISOString().slice(11, 16)};
}
function taipeiDate(offsetDays) {
const d = new Date(Date.now() + 8 * 3600e3 + (offsetDays || 0) * 86400e3);
return d.toISOString().slice(0, 10);
}
function companyExpired(c) {
return c.status === 'active' &&!c.neverExpire && c.expiresAt && Date.parse(c.expiresAt) < Date.now();
}
function findCompanyByName(name) {
return root.companies.find(c => c.name.trim().toLowerCase() === String(name || '').trim().toLowerCase()) || null;
}
async function sendMail(to, subject, message) {
if (!RESEND_API_KEY ||!to) return { ok: false, error: '尚未設定寄信金鑰'};
try {
const r = await fetch(RESEND_API_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + RESEND_API_KEY},
body: JSON.stringify({ from: '工廠排班 <onboarding@resend.dev>', to: [to], subject, text: message}),
signal: AbortSignal.timeout(8000)
});
const d = await r.json().catch(() => ({}));
if (!r.ok) { console.error('寄信失敗：', r.status, String(d.message || '').slice(0, 200)); return { ok: false, error: String(d.message || '寄送失敗')};}
console.log('信件已寄出：', to);
return { ok: true};
} catch (e) { console.error('寄信失敗：', e.message); return { ok: false, error: e.message};}
}
function installText() {
return '\n'
+ 'iPhone：用 Safari 打開網站 → 點下方「分享」→「加入主畫面」→「新增」。\n'
+ 'Android：用 Chrome 打開網站 → 右上「⋮」→「安裝應用程式」或「加到主畫面」。\n'
+ '加入主畫面後點圖示就能直接排班，不用再打網址。\n';
}
function ownerOf(c) { return c.users.find(u => u.role === 'owner') || null;}
function publicUser(u) {
return { id: u.id, account: u.account, name: u.name, email: u.email || '', role: u.role, status: u.status, mustChangePassword:!!u.mustChangePassword};
}
function mePayload(company, user) {
return {
company: { id: company.id, name: company.name, expiresAt: company.expiresAt || null, neverExpire: !!company.neverExpire },
user: publicUser(user), today: taipeiNow(),
employees: company.employees, shiftTypes: company.shiftTypes,
assignments: company.assignments, overtime: company.overtime
};
}

const MAINTENANCE_HTML = '<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>目前維修中</title></head><body style="margin:0;background:#0b0b10;color:#f2ead8;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center"><div><div style="font-size:64px">🔧</div><h1 style="color:#f5c542">目前維修中，請稍後</h1><p style="color:#a99f83">網站正在更新，幾分鐘後就會恢復。<br>這頁會自動重新整理，不用一直按。</p></div></body></html>';
function maintenanceKeyOk(req) {
const k = process.env.MAINTENANCE_KEY || '';
const given = String(req.headers['x-maintenance-key'] || '');
if (!k ||!given) return false;
const a = crypto.createHash('sha256').update(given).digest();
const b = crypto.createHash('sha256').update(k).digest();
return crypto.timingSafeEqual(a, b);
}
function maintenanceOn() { return!!(root.maintenanceUntil && Date.parse(root.maintenanceUntil) > Date.now());}
function recordVisit(req) {
const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
if (!ip) return;
const day = taipeiDate(0);
if (!root.visits.since) root.visits.since = day;
const hash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16);
if (!Array.isArray(root.visits.days[day])) root.visits.days[day] = [];
if (!root.visits.days[day].includes(hash)) { root.visits.days[day].push(hash); save();}
}
function visitsSummary() {
const days = root.visits.days || {};
const count = d => Array.isArray(days[d])? days[d].length: 0;
let total = 0, week = 0;
Object.keys(days).forEach(d => { total += count(d);});
for (let i = 0; i < 7; i++) week += count(taipeiDate(-i));
return { total, today: count(taipeiDate(0)), yesterday: count(taipeiDate(-1)), week, since: root.visits.since || null};
}

const server = http.createServer(async (req, res) => {
const url = new URL(req.url, 'http://x');
const p = url.pathname;
try {
if (maintenanceOn() && p!== '/admin' &&!p.startsWith('/api/admin/')) {
if (p.startsWith('/api/')) return sendJson(res, 503, { error: '目前維修中，請稍後再試'});
res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
return res.end(MAINTENANCE_HTML);
}
if (servePwa(req, res, p)) return;
if ((p === '/' || p === '/index.html') && req.method === 'GET') recordVisit(req);
if (p === '/' || p === '/index.html' || p === '/admin') {
const headers = { 'Content-Type': 'text/html; charset=utf-8'};
if (p === '/admin') { headers['X-Robots-Tag'] = 'noindex, nofollow'; headers['Cache-Control'] = 'no-store';}
res.writeHead(200, headers);
return res.end(fs.readFileSync(INDEX));
}
if (p === '/api/companies' && req.method === 'GET') {
// 公開下拉選單用：只回已註冊公司名稱（含待開通），不回帳號、信箱等資料
return sendJson(res, 200, { companies: root.companies.map(c => c.name)});
}
// 公司註冊申請（老闆）
if (p === '/api/register-company' && req.method === 'POST') {
const b = await readBody(req);
const companyName = String(b.companyName || '').trim();
const ownerName = String(b.ownerName || '').trim();
const account = String(b.account || '').trim(), pw = String(b.password || ''), pw2 = String(b.password2 || '');
const email = normEmail(b.email);
if (!companyName) return sendJson(res, 400, { error: '請填公司名稱'});
if (!ownerName) return sendJson(res, 400, { error: '請填你的姓名'});
const emailErr = emailError(email);
if (emailErr) return sendJson(res, 400, { error: emailErr});
if (!/^[A-Za-z0-9]+$/.test(account)) return sendJson(res, 400, { error: '帳號只能用英文或數字，不能用中文'});
if (pw.length < 6) return sendJson(res, 400, { error: '密碼至少 6 個字'});
if (pw!== pw2) return sendJson(res, 400, { error: '兩次密碼不一樣，請再確認'});
if (findCompanyByName(companyName)) return sendJson(res, 400, { error: '這個公司名稱已經有人用了，換一個或加分店名稱'});
const owner = { id: id(), account, name: ownerName, email, role: 'owner', status: 'active', mustChangePassword: false, createdAt: new Date().toISOString()};
setPw(owner, pw);
const company = {
id: id(), name: companyName, status: 'pending', neverExpire: false, expiresAt: null,
users: [owner], employees: [], shiftTypes: defaultShifts(), assignments: {}, overtime: [], createdAt: new Date().toISOString()
};
root.companies.push(company); save();
sendMail(email, '已收到你的公司註冊申請，請等開通',
'您好，感謝註冊「工廠排班」\n\n我們已經收到你的公司註冊申請了。\n公司：' + companyName + '\n帳號：' + account + '\n註冊信箱：' + email + '\n\n目前公司還在等開通，還不能登入。\n付款完成後請等賣家確認開通；開通後我們會再寄開通通知信到這個信箱，收到後用你申請的帳號密碼登入就可以。\n\n網站網址：' + SITE_URL + '\n');
if (NOTIFY_TO_EMAIL) sendMail(NOTIFY_TO_EMAIL, '有人申請註冊公司：' + companyName,
'有人送出公司註冊申請，正在等開通。確認他已付款後，到總管理後台按「開通公司」。\n\n公司：' + companyName + '\n老闆姓名：' + ownerName + '\n帳號：' + account + '\n信箱：' + email + '\n時間：' + new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei'}) + '\n\n總管理後台：' + SITE_URL + '/admin');
return sendJson(res, 200, { ok: true, pending: true, message: '註冊申請已送出。我們已寄信到你的信箱，請等賣家開通；開通後用申請的帳號密碼直接登入就可以。'});
}
// 登入
if (p === '/api/login' && req.method === 'POST') {
const b = await readBody(req);
const company = findCompanyByName(b.companyName);
if (!company) return sendJson(res, 400, { error: '找不到這家公司，請確認公司名稱有沒有打錯'});
if (company.status === 'pending') return sendJson(res, 403, { error: '公司還在等開通，開通後才能登入。付款後請等賣家開通。'});
if (company.status === 'disabled') return sendJson(res, 403, { error: '公司已停用，資料還在。請聯絡賣家啟用。'});
if (companyExpired(company)) return sendJson(res, 403, { error: '公司使用期限已到期，資料還在。到期前請聯絡賣家延長。'});
const account = String(b.account || '').trim();
const user = company.users.find(u => u.account.toLowerCase() === account.toLowerCase());
if (!user ||!checkPw(user, String(b.password || ''))) return sendJson(res, 400, { error: '帳號或密碼不對，請再確認'});
if (user.status === 'pending') return sendJson(res, 403, { error: '你的帳號還在等老闆審核，通過後才能登入。'});
const headers = startSession(res, company, user);
return sendJson(res, 200, { ok: true, data: mePayload(company, user)}, headers);
}
if (p === '/api/logout' && req.method === 'POST') {
const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
if (m) { delete root.sessions[m[1]]; save();}
return sendJson(res, 200, { ok: true}, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0'});
}
if (p === '/api/me' && req.method === 'GET') {
const s = sessionInfo(req);
if (!s) return sendJson(res, 401, { error: '請先登入'});
if (s.company.status!== 'active' || companyExpired(s.company)) return sendJson(res, 403, { error: '公司已停用或到期，資料還在。請聯絡賣家。'});
return sendJson(res, 200, { ok: true, data: mePayload(s.company, s.user)});
}
// 忘記密碼
if (p === '/api/forgot-password' && req.method === 'POST') {
const b = await readBody(req);
const company = findCompanyByName(b.companyName);
if (!company) return sendJson(res, 400, { error: '找不到這家公司，請確認公司名稱'});
const account = String(b.account || '').trim(), email = normEmail(b.email);
const user = company.users.find(u => u.account.toLowerCase() === account.toLowerCase());
if (!user) return sendJson(res, 400, { error: '找不到這個帳號，請檢查帳號有沒有打錯'});
if (!user.email || normEmail(user.email)!== email) return sendJson(res, 400, { error: '信箱跟註冊時填的不一樣，請填註冊時的那個信箱'});
root.resetRequests = root.resetRequests.filter(r =>!(r.companyId === company.id && r.userId === user.id && r.status === 'pending'));
root.resetRequests.push({ id: id(), companyId: company.id, userId: user.id, account: user.account, email: user.email, role: user.role, status: 'pending', createdAt: new Date().toISOString()});
save();
if (user.role === 'owner') {
if (NOTIFY_TO_EMAIL) sendMail(NOTIFY_TO_EMAIL, '老闆忘記密碼申請重設：' + company.name,
'公司「' + company.name + '」老闆（帳號 ' + user.account + '，信箱 ' + user.email + '）申請重設密碼。\n到總管理後台「密碼重設申請」核准，臨時密碼會寄到他的信箱。\n\n總管理後台：' + SITE_URL + '/admin');
} else {
const owner = ownerOf(company);
if (owner && owner.email) sendMail(owner.email, '員工忘記密碼申請重設：' + user.name,
'員工「' + user.name + '」（帳號 ' + user.account + '）申請重設密碼。\n請登入後在「員工管理」核准，臨時密碼會寄到他的信箱。\n\n網站網址：' + SITE_URL + '\n');
}
return sendJson(res, 200, { ok: true, message: '重設申請已送出。核准後臨時密碼會寄到你的信箱 ' + user.email + '，沒看到先看垃圾信件。'});
}
// 修改密碼（獨立頁）
if (p === '/api/change-password' && req.method === 'POST') {
const s = sessionInfo(req);
if (!s) return sendJson(res, 401, { error: '請先登入'});
const b = await readBody(req);
if (!checkPw(s.user, String(b.current || ''))) return sendJson(res, 400, { error: '目前密碼不對'});
const pw = String(b.password || ''), pw2 = String(b.password2 || '');
if (pw.length < 6) return sendJson(res, 400, { error: '新密碼至少 6 個字'});
if (pw!== pw2) return sendJson(res, 400, { error: '兩次新密碼不一樣，請再確認'});
setPw(s.user, pw); s.user.mustChangePassword = false; save();
return sendJson(res, 200, { ok: true, message: '密碼已改好，下次登入用新密碼。', data: mePayload(s.company, s.user)});
}
// 老闆功能（排班）
if (p.startsWith('/api/company/')) {
const s = sessionInfo(req);
if (!s) return sendJson(res, 401, { error: '請先登入' });
if (s.user.role !== 'owner') return sendJson(res, 403, { error: '只有老闆能用這個功能' });
const b = await readBody(req);
const c = s.company;
const done = message => sendJson(res, 200, { ok: true, message, data: mePayload(c, s.user) });
if (p === '/api/company/employee-save') {
const name = String(b.name || '').trim();
const hourly = Math.max(0, Number(b.hourly) || 0);
if (!name) return sendJson(res, 400, { error: '請填員工姓名' });
let emp = c.employees.find(e => e.id === b.id);
if (emp) { emp.name = name; emp.hourly = hourly; }
else { emp = { id: id(), name, hourly }; c.employees.push(emp); }
save(); return done('員工「' + name + '」已儲存。');
}
if (p === '/api/company/employee-delete') {
const emp = c.employees.find(e => e.id === b.id);
if (!emp) return sendJson(res, 400, { error: '找不到這個員工' });
c.employees = c.employees.filter(e => e.id !== emp.id);
Object.keys(c.assignments).forEach(k => { if (k.startsWith(emp.id + '|')) delete c.assignments[k]; });
c.overtime = c.overtime.filter(o => o.empId !== emp.id);
save(); return done('已刪除員工「' + emp.name + '」與他的班表、加班紀錄。');
}
if (p === '/api/company/shift-save') {
const name = String(b.name || '').trim();
if (!name) return sendJson(res, 400, { error: '請填班別名稱' });
const color = /^#[0-9a-fA-F]{6}$/.test(b.color || '') ? b.color : '#f5c542';
const hours = Math.min(24, Math.max(0, Number(b.hours) || 8));
const start = /^\d{2}:\d{2}$/.test(b.start || '') ? b.start : '08:00';
const end = /^\d{2}:\d{2}$/.test(b.end || '') ? b.end : '17:00';
let sh = c.shiftTypes.find(x => x.id === b.id);
if (sh) Object.assign(sh, { name, color, hours, start, end });
else { sh = { id: id(), name, color, hours, start, end }; c.shiftTypes.push(sh); }
save(); return done('班別「' + name + '」已儲存。');
}
if (p === '/api/company/shift-delete') {
const sh = c.shiftTypes.find(x => x.id === b.id);
if (!sh) return sendJson(res, 400, { error: '找不到這個班別' });
if (c.shiftTypes.length <= 1) return sendJson(res, 400, { error: '至少要留一個班別' });
c.shiftTypes = c.shiftTypes.filter(x => x.id !== sh.id);
Object.keys(c.assignments).forEach(k => { if (c.assignments[k] === sh.id) delete c.assignments[k]; });
save(); return done('已刪除班別「' + sh.name + '」，排到這個班的日子已清空。');
}
if (p === '/api/company/assign') {
const emp = c.employees.find(e => e.id === b.empId);
if (!emp) return sendJson(res, 400, { error: '找不到這個員工' });
if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return sendJson(res, 400, { error: '日期不對' });
const key = emp.id + '|' + b.date;
if (!b.shiftId || b.shiftId === 'clear') delete c.assignments[key];
else if (b.shiftId === 'off') c.assignments[key] = 'off';
else if (c.shiftTypes.some(x => x.id === b.shiftId)) c.assignments[key] = b.shiftId;
else return sendJson(res, 400, { error: '找不到這個班別' });
save(); return done('班表已更新。');
}
if (p === '/api/company/assign-month') {
const emp = c.employees.find(e => e.id === b.empId);
if (!emp) return sendJson(res, 400, { error: '找不到這個員工' });
if (!/^\d{4}-\d{2}$/.test(b.month || '')) return sendJson(res, 400, { error: '月份不對' });
if (b.shiftId !== 'off' && !c.shiftTypes.some(x => x.id === b.shiftId)) return sendJson(res, 400, { error: '請先選班別' });
const [y, m] = b.month.split('-').map(Number);
const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
const skipWeekend = !!b.skipWeekend;
for (let d = 1; d <= days; d++) {
const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
const date = b.month + '-' + String(d).padStart(2, '0');
if (skipWeekend && (dow === 0 || dow === 6)) c.assignments[emp.id + '|' + date] = 'off';
else c.assignments[emp.id + '|' + date] = b.shiftId;
}
save(); return done('已把「' + emp.name + '」' + b.month + ' 整月排好' + (skipWeekend ? '（週六日休假）' : '') + '。');
}
if (p === '/api/company/overtime-save') {
const emp = c.employees.find(e => e.id === b.empId);
if (!emp) return sendJson(res, 400, { error: '請選員工' });
if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return sendJson(res, 400, { error: '請選日期' });
const hours = Math.min(24, Math.max(0, Number(b.hours) || 0));
if (!hours) return sendJson(res, 400, { error: '請填加班小時' });
const rate = [1.34, 1.67, 2].includes(Number(b.rate)) ? Number(b.rate) : 1.34;
let rec = c.overtime.find(o => o.id === b.id);
if (rec) Object.assign(rec, { empId: emp.id, date: b.date, hours, rate });
else { rec = { id: id(), empId: emp.id, date: b.date, hours, rate }; c.overtime.push(rec); }
save(); return done('加班已記錄：' + emp.name + ' ' + b.date + ' ' + hours + ' 小時 × ' + rate + ' 倍，估約 NT$' + Math.round((emp.hourly || 0) * hours * rate) + '。');
}
if (p === '/api/company/overtime-delete') {
const rec = c.overtime.find(o => o.id === b.id);
if (!rec) return sendJson(res, 400, { error: '找不到這筆加班' });
c.overtime = c.overtime.filter(o => o.id !== rec.id);
save(); return done('加班紀錄已刪除。');
}
if (p === '/api/company/sample') {
if (c.employees.length) return sendJson(res, 400, { error: '已經有員工了，不用載入範例' });
['阿明', '小華', '阿強', '美玲'].forEach((name, i) => c.employees.push({ id: id(), name, hourly: 200 }));
const month = taipeiNow().date.slice(0, 7);
const [y, m] = month.split('-').map(Number);
const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
c.employees.forEach((emp, i) => {
for (let d = 1; d <= days; d++) {
const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
c.assignments[emp.id + '|' + month + '-' + String(d).padStart(2, '0')] =
(dow === 0 || dow === 6) ? 'off' : c.shiftTypes[i % c.shiftTypes.length].id;
}
});
save(); return done('範例已載入：4 位員工與本月班表，週六日休假。');
}
return sendJson(res, 404, { error: '找不到這個功能' });
}
// 總管理後台
if (p === '/api/admin/login' && req.method === 'POST') {
const b = await readBody(req);
if (!checkAdminPw(b.password)) return sendJson(res, 400, { error: '管理員密碼不對'});
const asid = crypto.randomBytes(24).toString('hex');
root.adminSessions[asid] = true; save();
return sendJson(res, 200, { ok: true}, { 'Set-Cookie': `asid=${asid}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 30}; SameSite=Lax`});
}
if (p === '/api/admin/maintenance' && req.method === 'POST') {
if (!maintenanceKeyOk(req) &&!isAdminReq(req)) return sendJson(res, 403, { error: '請先登入'});
const b = await readBody(req);
root.maintenanceUntil = b.on? new Date(Date.now() + 15 * 60e3).toISOString(): null;
save();
return sendJson(res, 200, { ok: true, maintenance:!!b.on, message: b.on? '維修模式已開啟：訪客會看到「目前維修中，請稍後」，15 分鐘後自動關閉。': '維修模式已關閉，網站恢復正常。'});
}
if (p.startsWith('/api/admin/')) {
if (!isAdminReq(req)) return sendJson(res, 401, { error: '請先登入總管理後台'});
if (p === '/api/admin/overview' && req.method === 'GET') {
return sendJson(res, 200, {
ok: true, visits: visitsSummary(), maintenance: maintenanceOn(), notifyEnabled: !!(RESEND_API_KEY && NOTIFY_TO_EMAIL),
companies: root.companies.map(c => {
const owner = ownerOf(c);
return {
id: c.id, name: c.name, status: c.status, expired: companyExpired(c),
expiresAt: c.expiresAt, neverExpire:!!c.neverExpire, createdAt: c.createdAt || null,
ownerName: owner? owner.name: '', ownerAccount: owner? owner.account: '', ownerEmail: owner? (owner.email || ''): '',
ownerCreatedAt: owner? (owner.createdAt || null): null,
employeeCount: Array.isArray(c.employees)? c.employees.length: 0,
userCount: Array.isArray(c.employees)? c.employees.length: 0
};
}),
resetRequests: root.resetRequests.filter(r => r.status === 'pending' && r.role === 'owner').map(r => {
const c = root.companies.find(x => x.id === r.companyId);
return { id: r.id, companyName: c? c.name: '', account: r.account, email: r.email, createdAt: r.createdAt};
})
});
}
if (p === '/api/admin/test-notify' && req.method === 'POST') {
await readBody(req);
if (!RESEND_API_KEY || !NOTIFY_TO_EMAIL) return sendJson(res, 200, { ok: false, message: '註冊通知信尚未開啟：寄信金鑰或通知信箱還沒設定好，無法寄測試信。'});
const r = await sendMail(NOTIFY_TO_EMAIL, '【工廠排班】測試通知信',
'這是一封測試通知信。\n\n收到這封信，代表「工廠排班」註冊通知信已開啟：有人註冊公司時，系統會寄信通知你到總管理後台開通。\n\n總管理後台：' + SITE_URL + '/admin\n時間：' + new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei'}));
if (r.ok) return sendJson(res, 200, { ok: true, message: '測試通知信已寄出，請到你的信箱查看（沒看到先看垃圾郵件）。'});
return sendJson(res, 200, { ok: false, message: '測試通知信寄送失敗：' + (r.error || '寄送失敗') + '。請確認寄信金鑰與通知信箱設定。'});
}
const b = await readBody(req);
if (p === '/api/admin/company-action') {
const c = root.companies.find(x => x.id === b.companyId);
if (!c) return sendJson(res, 400, { error: '找不到這家公司'});
const owner = ownerOf(c);
let message = '';
if (b.action === 'activate') {
c.status = 'active';
c.expiresAt = new Date(Date.now() + 7 * 86400e3).toISOString();
c.neverExpire = false; save();
message = '公司「' + c.name + '」已開通，期限到 ' + c.expiresAt.slice(0, 10) + '。';
if (owner && owner.email) {
const r = await sendMail(owner.email, '你的公司已開通，可以使用了',
'您好，感謝使用「工廠排班」\n\n你的公司已經開通，可以使用了！\n公司：' + c.name + '\n帳號：' + owner.account + '\n網站網址：' + SITE_URL + '\n登入時公司名稱填「' + c.name + '」，用你申請的密碼登入。\n\n\n1. 登入後先到「員工」新增員工姓名與時薪。\n2. 到「班別」確認早中晚班顏色、時間與工時，可自己改。\n3. 到「班表」選班別當刷子點格子排班，或整月快速排班。\n4. 「加班」記錄 1.34／1.67／2 倍加班，「統計」看每月天數、工時與加班費。\n\n' + installText() + '\n\n・第一次打開或太久沒開，網站喚醒約需等 50 秒。\n・帳號密碼請記好，不要告訴任何人。\n・使用期限到 ' + c.expiresAt.slice(0, 10) + '，到期前請聯絡賣家延長，資料會保留。\n');
if (!r.ok) message += '開通信寄送失敗，請改用其他方式通知老闆。';
}
} else if (b.action === 'disable') { c.status = 'disabled'; save(); message = '公司「' + c.name + '」已停用，資料保留。';}
else if (b.action === 'enable') { c.status = 'active'; save(); message = '公司「' + c.name + '」已啟用。';}
else if (b.action === 'extend7' || b.action === 'extend30') {
const days = b.action === 'extend7'? 7: 30;
const base = Math.max(Date.now(), c.expiresAt? Date.parse(c.expiresAt): 0);
c.expiresAt = new Date(base + days * 86400e3).toISOString();
c.neverExpire = false;
if (c.status!== 'pending') c.status = 'active';
save(); message = '公司「' + c.name + '」已延長 ' + days + ' 天，期限到 ' + c.expiresAt.slice(0, 10) + '。';
} else if (b.action === 'toggleNever') {
c.neverExpire =!c.neverExpire;
if (!c.neverExpire) c.expiresAt = new Date(Date.now() + 7 * 86400e3).toISOString();
save(); message = c.neverExpire? '公司「' + c.name + '」已設為永不到期。': '公司「' + c.name + '」改為會到期，期限先給 7 天到 ' + c.expiresAt.slice(0, 10) + '。';
} else if (b.action === 'delete') {
root.companies = root.companies.filter(x => x.id!== c.id);
Object.keys(root.sessions).forEach(k => { if (root.sessions[k].companyId === c.id) delete root.sessions[k];});
save(); message = '公司「' + c.name + '」已刪除。';
} else return sendJson(res, 400, { error: '不支援的操作'});
return sendJson(res, 200, { ok: true, message});
}
if (p === '/api/admin/review-reset') {
const r = root.resetRequests.find(x => x.id === b.requestId && x.status === 'pending');
if (!r) return sendJson(res, 400, { error: '找不到這筆重設申請'});
if (!b.approve) { r.status = 'rejected'; save(); return sendJson(res, 200, { ok: true, message: '已拒絕重設申請。'});}
const c = root.companies.find(x => x.id === r.companyId);
const user = c && c.users.find(u => u.id === r.userId);
if (!user) return sendJson(res, 400, { error: '找不到這個帳號'});
const temp = crypto.randomBytes(4).toString('hex');
setPw(user, temp); user.mustChangePassword = true; r.status = 'done'; save();
let message = '已核准重設，臨時密碼寄到申請人信箱。';
const mail = await sendMail(user.email, '你的臨時密碼',
'您好，你的密碼已重設。\n公司：' + c.name + '\n帳號：' + user.account + '\n臨時密碼：' + temp + '\n請用臨時密碼登入，登入後到「修改密碼」換成自己的新密碼。\n\n網站網址：' + SITE_URL + '\n');
if (!mail.ok) message = '已核准重設，但信寄不出去，臨時密碼是 ' + temp + '，請用其他方式告訴申請人。';
return sendJson(res, 200, { ok: true, message});
}
return sendJson(res, 404, { error: '找不到這個功能'});
}
return sendJson(res, 404, { error: '找不到這個頁面'});
} catch (e) {
console.error('伺服器錯誤：', e);
return sendJson(res, 500, { error: '伺服器錯誤，請稍後再試'});
}
});
initStorage().then(() => {
server.listen(PORT, () => console.log('工廠排班網站已啟動，連接埠 ' + PORT));
});
