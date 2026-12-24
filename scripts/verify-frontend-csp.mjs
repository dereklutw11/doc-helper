import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2']
]);

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`E2E assertion failed: ${msg}`);
  }
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Pure-Node ZIP (STORE) builder to synthesize a real minimal .xlsx workbook in memory for E2E testing.
 */
function buildStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const cdSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function buildMinimalXlsxBuffer() {
  return buildStoredZip([
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook><sheets><sheet name="停電組別" sheetId="1"/></sheets></workbook>'],
    ['xl/sharedStrings.xml', '<?xml version="1.0" encoding="UTF-8"?><sst><si><t>測試輪流停電組別A</t></si><si><t>A組</t></si></sst>'],
    ['xl/worksheets/sheet1.xml', '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData></worksheet>']
  ]);
}

function parseCloudflareHeaders(headersPath) {
  const result = {};
  if (!fs.existsSync(headersPath)) return result;
  const lines = fs.readFileSync(headersPath, 'utf8').split(/\r?\n/);
  let inGlobalBlock = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      inGlobalBlock = trimmed === '/*';
      continue;
    }
    if (!inGlobalBlock) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (key && val) result[key] = val;
  }
  return result;
}

function startStaticServer(headers) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let relPath = decodeURIComponent(reqUrl.pathname);
      if (relPath === '/') relPath = '/index.html';
      if (relPath.startsWith('/cdn-cgi/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ email: 'e2e@example.com' }));
        return;
      }
      const filePath = path.resolve(WEB_DIR, `.${relPath}`);
      if (!filePath.startsWith(WEB_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES.get(ext) || 'application/octet-stream';
      res.writeHead(200, { ...headers, 'Content-Type': mime });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function main() {
  const cfHeaders = parseCloudflareHeaders(path.join(WEB_DIR, '_headers'));
  if (!cfHeaders['Content-Security-Policy']) {
    console.warn('WARN: No Content-Security-Policy header found in web/_headers');
  }
  const { server, url } = await startStaticServer(cfHeaders);
  let browser;
  try {
    const pw = process.env.PLAYWRIGHT_DIR
      ? createRequire(path.join(process.env.PLAYWRIGHT_DIR, 'package.json'))('playwright')
      : await import('playwright');
    const { chromium } = pw;

    const launchOpts = { headless: true };
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
      launchOpts.executablePath = process.env.CHROME_PATH;
    } else if (!process.env.CI && fs.existsSync(macChrome)) {
      launchOpts.executablePath = macChrome;
    }

    browser = await chromium.launch(launchOpts);
    const context = await browser.newContext();
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    const page = await context.newPage();

    const cspViolations = [];
    const pageErrors = [];
    const failedAssets = [];
    let lastAiRequestBody = null;
    let reviewRunCount = 0;
    const mockBaselines = {};
    const mockSpecsList = [
      { id: 101, projectTag: '測試標案A', title: '技術規範第一章', fileName: 'specA1.pdf', charCount: 2400, version: 1, uploadedBy: 'e2e@example.com', uploadedByName: '測試員', updatedAt: '2026-12-20T01:00:00.000Z', contentText: '契約工作說明書第8條：須每日酒測、勤前教育及資安合規。' },
      { id: 102, projectTag: '測試標案A', title: '技術規範第二章', fileName: 'specA2.pdf', charCount: 3100, version: 2, uploadedBy: 'e2e@example.com', uploadedByName: '測試員', updatedAt: '2026-12-21T01:00:00.000Z', contentText: '嚴禁使用大陸廠牌資通訊設備，須辦理 FAT/SAT/SIT 與燒機測試。' },
      { id: 201, projectTag: '測試標案B', title: '施工規範', fileName: 'specB1.pdf', charCount: 1500, version: 1, uploadedBy: 'e2e@example.com', uploadedByName: '測試員', updatedAt: '2026-12-19T01:00:00.000Z', contentText: '施工期間須依交維計畫辦理夜間封道。' }
    ];

    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', e => {
        window.__cspViolations.push({
          directive: e.violatedDirective,
          blockedURI: e.blockedURI,
          sourceFile: e.sourceFile
        });
      });
    });

    page.on('pageerror', err => {
      pageErrors.push(err.message || String(err));
    });

    page.on('console', msg => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (/content security policy|refused to load|refused to execute/i.test(text)) {
          cspViolations.push({ console: text });
        }
      }
    });

    page.on('requestfailed', req => {
      const reqUrl = req.url();
      const type = req.resourceType();
      if (reqUrl.includes('/cdn-cgi/') || reqUrl.includes('workers.dev') || reqUrl.includes('generativelanguage.googleapis.com')) {
        return;
      }
      if (['stylesheet', 'script', 'font'].includes(type)) {
        failedAssets.push({ url: reqUrl, type, reason: req.failure()?.errorText || 'failed' });
      }
    });

    // Mock Worker API endpoints so E2E runs cleanly without real auth/AI secrets
    await page.route('https://doc-ai-proxy.derek-lutw11.workers.dev/**', async route => {
      const reqUrl = route.request().url();
      const method = route.request().method();

      if (reqUrl.includes('/api/projects/me')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            role: 'admin',
            canViewWork: false,
            canViewProjects: true,
            canViewAppraisal: true,
            appraisalRole: 'admin',
            appraisalProjects: ['14124', '13120'],
            canManagePermissions: true
          })
        });
      }
      if (reqUrl.includes('/api/appraisal/bootstrap')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            access: { canViewAppraisal: true, role: 'admin', isAdmin: true, scopedProjects: ['14124', '13120'], canManageSettings: true },
            startYear: 2026,
            startQuarter: 4,
            startYm: '2026-10',
            defaultYear: 2026,
            defaultQuarter: 4,
            projects: [
              { projNo: '14124', shortName: '14124 蘇花', fullName: '蘇花路廊', window: { openDate: '2027-01-04', closeDate: '2027-01-11' }, editState: { state: 'before_open', label: '尚未開放（116/01/04 開放）', canPmEdit: false } },
              { projNo: '13120', shortName: '13120 南迴', fullName: '南迴公路', window: { openDate: '2027-01-04', closeDate: '2027-01-11' }, editState: { state: 'before_open', label: '尚未開放（116/01/04 開放）', canPmEdit: false } }
            ],
            settings: { targetProjects: ['14124', '13120'], remindDaysBefore: 3, pmDeputies: {}, aiModel: 'gemini-helium', scoringRubric: '基準線測試', calibrationWeights: { '14124': { complexity: 4, hardship: 0 }, '13120': { complexity: 0, hardship: 1 }, awardCap: 12 } },
            allEvaluators: { '14124': { inheritedDeputyEmail: 'dep@ceci.com.tw', explicitDeputyEmail: '' }, '13120': { inheritedDeputyEmail: '', explicitDeputyEmail: '' } },
            unitMembers: [
              { email: 'alice@ceci.com.tw', empNo: '60001', displayName: '王小明', primaryProject: '14124', orgLevel: 'engineer', isOnLeave: false },
              { email: 'bob@ceci.com.tw', empNo: '60002', displayName: '陳大華', primaryProject: '14124', orgLevel: 'engineer', isOnLeave: false },
              { email: 'lin@ceci.com.tw', empNo: 'TM001', displayName: '林測試', primaryProject: '14124', orgLevel: 'engineer', isOnLeave: false }
            ]
          })
        });
      }
      if (reqUrl.includes('/api/appraisal/quarterly')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            year: 2026,
            quarter: 4,
            projectNo: '14124',
            projectShortName: '14124 蘇花',
            window: { openDate: '2027-01-04', closeDate: '2027-01-11' },
            editState: { state: 'closed_locked', label: '已逾截止日鎖定（116/01/11 截止，僅供檢視）', canPmEdit: false },
            canEdit: true,
            cycle: { status: 'draft', manualOpenOverride: false },
            entries: [
              { employeeEmail: 'alice@ceci.com.tw', employeeName: '王小明', empNo: '60001', orgLevel: 'engineer', activeMonths: 3, fullQuarterLeave: false, isExempt: false, rankOrder: 1, topPct: 34, aiWorkDescription: '隧道照明與配電系統維護', aiWorkExecution: '例行業務穩定達成，無逾期或異常紀錄', aiWorkMetrics: { total: 4, closed: 4, overdue: 0, extensions: 0 } },
              { employeeEmail: 'bob@ceci.com.tw', employeeName: '陳大華', empNo: '60002', orgLevel: 'engineer', activeMonths: 3, fullQuarterLeave: false, isExempt: false, rankOrder: 2, topPct: 67, aiWorkDescription: '交控設備巡檢與紀錄彙整', aiWorkExecution: '例行業務穩定達成', aiWorkMetrics: { total: 3, closed: 3, overdue: 0, extensions: 0 } },
              { employeeEmail: 'lin@ceci.com.tw', employeeName: '林測試', empNo: 'TM001', orgLevel: 'engineer', activeMonths: 3, fullQuarterLeave: false, isExempt: false, rankOrder: 3, topPct: 100, aiWorkDescription: '現場施工查核協辦', aiWorkExecution: '有一筆展延追蹤中', aiWorkMetrics: { total: 2, closed: 1, overdue: 0, extensions: 1 } }
            ],
            exemptEntries: []
          })
        });
      }
      if (reqUrl.includes('/api/appraisal/evidence')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            year: 2026,
            months: ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'],
            matrix: [
              {
                employeeEmail: 'alice@ceci.com.tw',
                employeeName: '王小明',
                empNo: '60001',
                primaryProject: '14124',
                months: ['not_started', 'not_started', 'not_started', 'not_started', 'not_started', 'not_started', 'not_started', 'not_started', 'not_started', 'missing', 'missing', 'missing']
              }
            ],
            records: []
          })
        });
      }
      if (reqUrl.includes('/api/appraisal/awards')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ year: 2026, awards: [] })
        });
      }
      if (reqUrl.includes('/api/appraisal/annual/calibration') && method === 'PUT') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, updatedCount: 3 }) });
      }
      if (reqUrl.includes('/api/appraisal/annual/baselines') && method === 'PUT') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, saved: 3 }) });
      }
      if (reqUrl.includes('/api/appraisal/annual/self-reviews') && method === 'PUT') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, saved: 1, unmatched: [] }) });
      }
      if (reqUrl.includes('/api/appraisal/annual/generate') && method === 'POST') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            generatedCount: 3,
            skippedManualCount: 0,
            modelUsed: 'gemini-helium',
            calibrationReport: {
              horizontalComparisonMd: '本年度跨案比較顯示蘇花系統規模與介面複雜度較高，王小明於隧道照明異常排解具備具體成果；陳大華例行維運穩定達成。',
              boundaryCases: [
                {
                  title: '跨案前段邊界對照',
                  employees: ['王小明（14124 蘇花）', '林南迴（13120 南迴）'],
                  comparison: '兩者 Q4 季評皆居前段；蘇花案年度完成 12 件無逾期，南迴案駐點偏遠且獲業主嘉獎。',
                  recommendation: '維持王小明第 1 名、林南迴第 2 名。'
                }
              ],
              generatedAt: '2026-12-24T16:00:00.000Z'
            }
          })
        });
      }
      if (reqUrl.includes('/api/appraisal/annual/review/') && method === 'PUT') {
        const body = JSON.parse(route.request().postData() || '{}');
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, isManualEdited: true, ...body })
        });
      }
      if (reqUrl.includes('/api/appraisal/annual/refine-field') && method === 'POST') {
        const body = JSON.parse(route.request().postData() || '{}');
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, fieldKey: body.fieldKey, previousText: body.currentText || '', refinedText: '精簡後客觀事實評語（依據 115 Q4 季評）。', charCount: 22, isManualEdited: true })
        });
      }
      if (reqUrl.includes('/api/appraisal/annual') && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            year: 2026,
            weights: { '14124': { complexity: 4, hardship: 0 }, '13120': { complexity: 0, hardship: 1 }, awardCap: 12 },
            selfReviewPortalOpen: false,
            rubric: '做到該職級本分為基準（中段）',
            aiModel: 'gemini-helium',
            readiness: {
              expectedQuarterCount: 2,
              submittedQuarterCount: 2,
              quarterStatus: [],
              pendingAwardsCount: 0,
              selfReviewCount: 1,
              baselineCount: 2,
              totalEmployees: 3,
              generatedCount: 2,
              manualEditedCount: 0
            },
            calibrationReport: {
              horizontalComparisonMd: '跨案橫向校準摘要：14124 蘇花任務量體大，13120 南迴駐點偏遠，整體表現依客觀事實排序。',
              boundaryCases: [
                {
                  title: '跨案前段邊界對照',
                  employees: ['王小明（14124 蘇花）', '林南迴（13120 南迴）'],
                  comparison: '兩者 Q4 季評皆居前段；蘇花案年度完成 12 件無逾期，南迴案駐點偏遠且獲業主嘉獎。',
                  recommendation: '維持王小明第 1 名、林南迴第 2 名。'
                }
              ],
              generatedAt: '2026-12-24T16:00:00.000Z'
            },
            rows: [
              {
                employeeEmail: 'alice@ceci.com.tw',
                employeeName: '王小明',
                empNo: '60001',
                primaryProject: '14124',
                projectShortName: '14124 蘇花',
                orgLevel: 'engineer',
                activeMonthsYear: 12,
                q1Rank: null, q1Total: null, q2Rank: null, q2Total: null, q3Rank: null, q3Total: null, q4Rank: 1, q4Total: 2,
                basePrScore: 75,
                complexityAdj: 4,
                hardshipAdj: 0,
                rawAwardPoints: 3,
                awardBonus: 3,
                calibratedScore: 82,
                finalRank: 1,
                isFinalRankManual: false,
                selfReviewText: '完成隧道照明系統改善。',
                majorContributions: '完成隧道照明與配電系統穩定維運，排除重大異常 2 起，全年零逾期交付。',
                improvementAreas: '建議將故障排解經驗整理為標準檢核表以利新進同仁傳承。',
                personalStrengths: '具備跨土建與機電界面協調能力，危機應變時程控管嚴謹。',
                developmentBehaviors: '可進一步強化採購變更與契約風險預判之書面彙整深度。',
                aiEvidenceCitations: ['115年12月組務會議', '115 Q4 蘇花季評 #1', '業主嘉獎 (+3)'],
                isManualEdited: false,
                baseline: { jobGrade: '資深工程師', roleDuties: '隧道機電維運', difficultyLevel: 'high', expectedStandard: '零重大停機' }
              },
              {
                employeeEmail: 'lin@ceci.com.tw',
                employeeName: '林南迴',
                empNo: '60005',
                primaryProject: '13120',
                projectShortName: '13120 南迴',
                orgLevel: 'engineer',
                activeMonthsYear: 9,
                q1Rank: null, q1Total: null, q2Rank: null, q2Total: null, q3Rank: null, q3Total: null, q4Rank: 1, q4Total: 1,
                basePrScore: 50,
                complexityAdj: 0,
                hardshipAdj: 1,
                rawAwardPoints: 6,
                awardBonus: 6,
                calibratedScore: 57,
                finalRank: 2,
                isFinalRankManual: false,
                selfReviewText: '',
                majorContributions: '駐點期間維持交控中心設備妥善率達標，並協辦金質獎佐證資料。',
                improvementAreas: '復職後建議加強跨案月報時程對齊。',
                personalStrengths: '現場應變穩定，與業主及維運廠商溝通順暢。',
                developmentBehaviors: '拓展交控資安合規檢核實務經驗。',
                aiEvidenceCitations: ['115 Q4 南迴季評 #1', '金質獎 (+6)'],
                isManualEdited: false,
                baseline: { jobGrade: '工程師', roleDuties: '南迴交控駐點', difficultyLevel: 'standard', expectedStandard: '例行妥善達標' }
              },
              {
                employeeEmail: 'bob@ceci.com.tw',
                employeeName: '陳大華',
                empNo: '60002',
                primaryProject: '14124',
                projectShortName: '14124 蘇花',
                orgLevel: 'engineer',
                activeMonthsYear: 12,
                q1Rank: null, q1Total: null, q2Rank: null, q2Total: null, q3Rank: null, q3Total: null, q4Rank: 2, q4Total: 2,
                basePrScore: 25,
                complexityAdj: 4,
                hardshipAdj: 0,
                rawAwardPoints: 0,
                awardBonus: 0,
                calibratedScore: 29,
                finalRank: 3,
                isFinalRankManual: false,
                selfReviewText: '',
                majorContributions: '',
                improvementAreas: '',
                personalStrengths: '',
                developmentBehaviors: '',
                aiEvidenceCitations: [],
                isManualEdited: false,
                baseline: { jobGrade: '', roleDuties: '', difficultyLevel: 'standard', expectedStandard: '' }
              }
            ]
          })
        });
      }
      if (reqUrl.includes('/api/permissions') && method === 'GET') {
        const emptyBucket = {
          companyTotal: 0,
          companyPrompt: 0,
          companyOutput: 0,
          companyRequests: 0,
          freeTotal: 0,
          freeRequests: 0,
          paidTotal: 0,
          paidRequests: 0,
          customTotal: 0,
          customPrompt: 0,
          customOutput: 0,
          customRequests: 0
        };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            users: [
              {
                email: 'alice@example.com',
                empNo: 'A002',
                displayName: '王小明',
                isInUnit: true,
                canAccessWork: true,
                role: 'pm',
                assignedProjects: ['14124'],
                orgLevel: 'pe',
                workProjectScope: ['14124'],
                workSpecialty: ['機電'],
                updatedAt: '2026-12-22T01:00:00.000Z',
                tokenUsage: {
                  month: {
                    companyTotal: 125400,
                    companyPrompt: 95000,
                    companyOutput: 30400,
                    companyRequests: 18,
                    freeTotal: 100400,
                    freeRequests: 15,
                    paidTotal: 25000,
                    paidRequests: 3,
                    customTotal: 4200,
                    customPrompt: 3000,
                    customOutput: 1200,
                    customRequests: 2
                  },
                  quarter: {
                    companyTotal: 380000,
                    companyPrompt: 290000,
                    companyOutput: 90000,
                    companyRequests: 54,
                    freeTotal: 320000,
                    freeRequests: 48,
                    paidTotal: 60000,
                    paidRequests: 6,
                    customTotal: 4200,
                    customPrompt: 3000,
                    customOutput: 1200,
                    customRequests: 2
                  },
                  year: {
                    companyTotal: 1420000,
                    companyPrompt: 1100000,
                    companyOutput: 320000,
                    companyRequests: 210,
                    freeTotal: 1200000,
                    freeRequests: 185,
                    paidTotal: 220000,
                    paidRequests: 25,
                    customTotal: 12000,
                    customPrompt: 9000,
                    customOutput: 3000,
                    customRequests: 5
                  }
                }
              },
              {
                email: 'bob@example.com',
                empNo: 'A001',
                displayName: '陳大華',
                isInUnit: true,
                canAccessWork: true,
                role: 'user',
                assignedProjects: [],
                orgLevel: 'engineer',
                workProjectScope: [],
                workSpecialty: ['交控'],
                updatedAt: '2026-12-22T01:00:00.000Z',
                tokenUsage: {
                  month: { ...emptyBucket },
                  quarter: { ...emptyBucket, companyTotal: 5200, companyPrompt: 4000, companyOutput: 1200, companyRequests: 2, freeTotal: 5200, freeRequests: 2 },
                  year: { ...emptyBucket, companyTotal: 5200, companyPrompt: 4000, companyOutput: 1200, companyRequests: 2, freeTotal: 5200, freeRequests: 2 }
                }
              }
            ],
            settings: {
              unitName: '營運管理組',
              unitHeadcountLimit: 52,
              unitMemberCount: 2,
              directoryLastSyncedAt: '2026-12-22T01:00:00.000Z'
            },
            zeroTrustConfigured: true,
            tokenUsageSummary: {
              periods: {
                monthStart: '2026-12-01',
                quarterStart: '2026-10-01',
                yearStart: '2026-01-01',
                labelMonth: '2026/12',
                labelQuarter: '2026 Q4',
                labelYear: '2026 年'
              },
              teamTotals: {
                month: {
                  companyTotal: 125400,
                  companyPrompt: 95000,
                  companyOutput: 30400,
                  companyRequests: 18,
                  freeTotal: 100400,
                  freeRequests: 15,
                  paidTotal: 25000,
                  paidRequests: 3,
                  customTotal: 4200,
                  customPrompt: 3000,
                  customOutput: 1200,
                  customRequests: 2
                },
                quarter: {
                  companyTotal: 385200,
                  companyPrompt: 294000,
                  companyOutput: 91200,
                  companyRequests: 56,
                  freeTotal: 325200,
                  freeRequests: 50,
                  paidTotal: 60000,
                  paidRequests: 6,
                  customTotal: 4200,
                  customPrompt: 3000,
                  customOutput: 1200,
                  customRequests: 2
                },
                year: {
                  companyTotal: 1425200,
                  companyPrompt: 1104000,
                  companyOutput: 321200,
                  companyRequests: 212,
                  freeTotal: 1205200,
                  freeRequests: 187,
                  paidTotal: 220000,
                  paidRequests: 25,
                  customTotal: 12000,
                  customPrompt: 9000,
                  customOutput: 3000,
                  customRequests: 5
                }
              }
            }
          })
        });
      }
      if (reqUrl.includes('/api/projects/chat') && method === 'POST') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            answer: '經查 **13120** 本月累計認列較上月增加 300.0 萬元，目前認列瓶頸為「卡在成本指定」。',
            usedModel: 'gemini-3.5-flash-lite',
            keyTier: 'Free-Tier',
            scope: { role: 'admin', projectNos: ['13120', '14124'] }
          })
        });
      }
      if (reqUrl.includes('/api/projects') && !reqUrl.includes('/api/projects/me') && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            role: 'admin',
            usedHeadcount: 52,
            rosterEmploymentBreakdown: {
              byProject: {
                '14124': { fullTime: 25, temp: 10, other: 0, total: 35 },
                '13120': { fullTime: 12, temp: 5, other: 0, total: 17 }
              },
              unassigned: { fullTime: 1, temp: 0, other: 0, total: 1 },
              total: { fullTime: 38, temp: 15, other: 0, total: 53 }
            },
            settings: {
              unitName: '營運管理組',
              unitHeadcountLimit: 52,
              unitMemberCount: 52,
              br208ProfitCapRate: 0.35,
              br208BaseProfitRate: 0.2,
              annualProfitTarget: 50000000,
              projectsLastSyncedAt: '2026-12-22T01:00:00.000Z'
            },
            unitMembers: [
              { empNo: '60001', displayName: '鄭子玔', email: 'zheng@example.com' },
              { empNo: '60006', displayName: '吳心琪', email: 'wu@example.com' }
            ],
            projects: [
              {
                projNo: '13120',
                projName: '南迴安朔交控維運案',
                pmName: '鄭子玔',
                pmEmail: 'zheng@example.com',
                status: 'active',
                dataYm: '115/12',
                headcount: 17,
                deptServiceFee: 100000000,
                budgetAmount: 80000000,
                actualProgress: 0.5,
                prevYearCumRecognized: 30000000,
                cumActualCost: 32000000,
                prevYearCumCost: 20000000,
                outsourcingPayable: 2000000,
                cumBilledAmount: 45000000,
                cumCollectedAmount: 40000000,
                customRecognizedProgress: 0.45,
                monthlySnapshots: [
                  { dataYm: '115/12', deptServiceFee: 100000000, budgetAmount: 80000000, recognizedProgress: 0.45, costProgress: 0.425, cumRecognizedAmount: 45000000, source: 'sync' },
                  { dataYm: '115/11', deptServiceFee: 100000000, budgetAmount: 80000000, recognizedProgress: 0.42, costProgress: 0.40, cumRecognizedAmount: 42000000, source: 'progress_view' },
                  { dataYm: '115/10', deptServiceFee: 100000000, budgetAmount: 80000000, recognizedProgress: 0.40, costProgress: 0.38, cumRecognizedAmount: 40000000, source: 'progress_view' },
                  { dataYm: '116/12', deptServiceFee: 100000000, budgetAmount: 80000000, recognizedProgress: 0, actualProgress: 0, costProgress: 0, source: 'progress_view' }
                ]
              },
              {
                projNo: '14124',
                projName: '蘇花路廊交控維運案',
                pmName: '吳心琪',
                pmEmail: 'wu@example.com',
                status: 'active',
                dataYm: '115/12',
                headcount: 35,
                deptServiceFee: 200000000,
                budgetAmount: 150000000,
                actualProgress: 0.3,
                prevYearCumRecognized: 20000000,
                cumActualCost: 40000000,
                prevYearCumCost: 15000000,
                outsourcingPayable: 5000000,
                cumBilledAmount: 50000000,
                cumCollectedAmount: 45000000,
                customRecognizedProgress: 0.25,
                monthlySnapshots: [
                  { dataYm: '115/12', deptServiceFee: 200000000, budgetAmount: 150000000, recognizedProgress: 0.25, costProgress: 0.30, cumRecognizedAmount: 50000000, source: 'sync' },
                  { dataYm: '115/11', deptServiceFee: 200000000, budgetAmount: 150000000, recognizedProgress: 0.255, costProgress: 0.29, cumRecognizedAmount: 51000000, source: 'progress_view' }
                ]
              }
            ]
          })
        });
      }
      if (reqUrl.includes('/api/history') && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ items: [], storage: 'd1' })
        });
      }
      if (reqUrl.includes('/api/history') && method === 'POST') {
        return route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'mock-hist-1' })
        });
      }
      if (reqUrl.includes('/api/specs/baseline') && (method === 'POST' || method === 'PUT')) {
        const body = JSON.parse(route.request().postData() || '{}');
        const projSpecs = mockSpecsList.filter(sp => sp.projectTag === body.projectTag);
        const baselineObj = {
          projectTag: body.projectTag,
          baselineText: body.baselineText || '',
          coveredSpecs: projSpecs.map(sp => ({ id: sp.id, title: sp.title, fileName: sp.fileName, version: sp.version, charCount: sp.charCount })),
          specFingerprint: 'mock-fp',
          currentFingerprint: 'mock-fp',
          isStale: false,
          newOrUpdatedCount: 0,
          removedCount: 0,
          updatedBy: 'e2e@example.com',
          updatedByName: '測試員',
          updatedAt: new Date().toISOString()
        };
        mockBaselines[body.projectTag] = baselineObj;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ baseline: baselineObj })
        });
      }
      const specDetailMatch = reqUrl.match(/\/api\/specs\/(\d+)(?:\?|$)/);
      if (specDetailMatch && method === 'GET') {
        const target = mockSpecsList.find(sp => sp.id === Number(specDetailMatch[1]));
        return route.fulfill({
          status: target ? 200 : 404,
          contentType: 'application/json',
          body: JSON.stringify(target ? { spec: target } : { error: 'Not found' })
        });
      }
      if (reqUrl.includes('/api/specs') && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            specs: mockSpecsList.map(({ contentText: _omit, ...rest }) => rest),
            recentProjects: ['測試標案A', '測試標案B'],
            allProjects: [
              { projectTag: '測試標案A', count: 2, lastUpdatedAt: '2026-12-21T01:00:00.000Z' },
              { projectTag: '測試標案B', count: 1, lastUpdatedAt: '2026-12-19T01:00:00.000Z' }
            ],
            baselines: mockBaselines
          })
        });
      }
      if (method === 'POST' && /workers\.dev\/?$/.test(reqUrl)) {
        lastAiRequestBody = JSON.parse(route.request().postData() || '{}');
        const promptTxt = JSON.stringify(lastAiRequestBody);
        const isBaselineReq = promptTxt.includes('階段一：建立審查基準');
        const isReviewReq = !isBaselineReq && promptTxt.includes('五大聯席審查維度');
        const isMinutesReq = !isBaselineReq && !isReviewReq && (promptTxt.includes('洽公／會議／電話紀要') || promptTxt.includes('【功能：會議紀錄'));
        if (isReviewReq) reviewRunCount += 1;
        const mockParsed = isBaselineReq
          ? {
              baselineMarkdown: '### 一、已確認接收之基準文件清單\n1. 技術規範第一章 (v1)\n2. 技術規範第二章 (v2)\n### 二、本案關鍵履約要件總表\n- 標案名稱：測試標案A\n- 工期：365日曆天'
            }
          : isMinutesReq
            ? {
                score: 88,
                status: '微調後陳核',
                reviewRecommendation: '微調後陳核',
                topCriticalFindings: ['第一案辦理期限尚未載明（待確認）'],
                openingGreeting: '已完成紀要整理',
                summary: '【總體檢核結論：微調後陳核】已完成公司紀要分欄與待辦清冊萃取。',
                securityAlerts: [],
                imageAnomalies: [],
                metrics: { structure: '完整', tone: '客觀', typosCount: '0 處', privacy: '無風險' },
                issues: [],
                typos: [],
                improvedText: '主旨：業主通知確認交控設備驗收測試時程\n摘要：請承攬廠商提送修正後光纖鏈路測試報告。',
                companyForm: {
                  formType: 'company_memo',
                  formTitle: '洽公／會議／電話紀要',
                  fields: [
                    { key: 'memoType', label: '種類', value: '電話', isInternal: false },
                    { key: 'subject', label: '主旨', value: '業主通知確認交控設備驗收測試時程', isInternal: false },
                    { key: 'summary', label: '摘要／結論', value: '請承攬廠商提送修正後光纖鏈路測試報告。', isInternal: false }
                  ]
                },
                actionItems: [
                  { task: '提送修正後光纖鏈路測試報告', owner: '承攬廠商', dueDate: '116年1月15日' }
                ],
                procurementNote: '本內容僅供參考，仍請依 貴單位內規及採購契約具體條文辦理。'
              }
          : isReviewReq
            ? reviewRunCount === 2
              ? {
                  score: 62,
                  status: '退回重送',
                  reviewRecommendation: '退回重送',
                  topCriticalFindings: ['漏未納入資通安全風險（依據：資通安全管理法）'],
                  openingGreeting: '已完成專家委員會審查（無 reviewSheet 測試）',
                  summary: '【總體審查結論：退回重送】測試缺少 reviewSheet 時前端自動兜底。',
                  securityAlerts: [],
                  imageAnomalies: [],
                  metrics: { structure: '缺資安章節', tone: '1 項重大缺失', typosCount: '重大 1', privacy: '無紅線風險' },
                  issues: [
                    {
                      category: 'P.10 風險矩陣',
                      severity: '重大缺失',
                      originalText: '缺資安項目',
                      comment: '漏未納入資通安全風險。【依據：資通安全管理法】',
                      recommendation: '請補列資安防護與連線管制措施。'
                    }
                  ],
                  typos: [],
                  improvedText: '審查結論簡要摘要文字',
                  procurementNote: ''
                }
              : {
                  score: 68,
                  status: '退回重送',
                  reviewRecommendation: '退回重送',
                  topCriticalFindings: [
                    '品管人員違規兼任工地主任【依據：品管要點第4點】',
                    '缺少原廠出廠證明與試驗報告【依據：技術規範第二章】'
                  ],
                  openingGreeting: '已完成產官學專家審查委員會聯席審查',
                  summary: '【總體審查結論：退回重送】品管組織不符規定且缺少契約檢驗標準。',
                  securityAlerts: [],
                  imageAnomalies: [],
                  metrics: { structure: '缺停留點', tone: '2 項不符', typosCount: '重大 1 / 契約不符 1', privacy: '無紅線風險' },
                  issues: [],
                  typos: [],
                  improvedText: '審查摘要文字',
                  reviewSheet: {
                    submitDate: '115年12月15日',
                    submitVersion: '第1版',
                    projectName: '測試工程',
                    agencyName: '測試機關',
                    supervisorUnit: '台灣世曦工程顧問股份有限公司',
                    contractorName: '測試廠商',
                    reviewItem: '施工品質計畫書',
                    items: [
                      { seq: 1, pageRef: 'P.5 第二章', comment: '品管人員不得兼任工地主任。【依據：品管要點第4點】', remark: '重大缺失' },
                      { seq: 2, pageRef: 'P.12 第三章', comment: '請補附出廠證明及試驗報告。【依據：技術規範第二章】', remark: '契約不符' }
                    ]
                  },
                  procurementNote: ''
                }
          : {
              score: 96,
              status: '合規通過',
              reviewRecommendation: '修正後發文',
              topCriticalFindings: [
                '主旨語氣已調整為正式上行／平行公文用語',
                '補齊原核定文號沿用對照'
              ],
              openingGreeting: '已完成 E2E 模擬檢核',
              summary: '【總體檢核結論：修正後發文】已完成公司表單欄位產出與舊案差異比對。',
              securityAlerts: [],
              imageAnomalies: [],
              metrics: { structure: '完整', tone: '合宜', typosCount: '0 處', privacy: '無風險' },
              issues: [],
              typos: [],
              improvedText: '主旨：檢送修正後測試計畫書\n\n說明：\n一、依原核定文號續辦。',
              companyForm: {
                formType: 'letter',
                formTitle: '函(書函)稿',
                fields: [
                  { key: 'internalNote', label: '簽稿說明', value: '本案係依前案核定函辦理變更，呈請核閱。', isInternal: true },
                  { key: 'docType', label: '文別', value: '函', isInternal: false },
                  { key: 'to', label: '正本', value: '測試機關', isInternal: false },
                  { key: 'subject', label: '主旨', value: '檢送修正後測試計畫書，請查照。', isInternal: false },
                  { key: 'body', label: '說明', value: '一、依原核定文號續辦。\n二、調整承辦聯絡窗口如附件。', isInternal: false }
                ]
              },
              revisionDiff: [
                { field: '原核定文號', previousVal: '字第1150001號', updatedVal: '字第1150001號', changeType: '沿用' },
                { field: '預計完成日', previousVal: '115年12月31日', updatedVal: '116年3月31日', changeType: '異動' }
              ],
              procurementNote: ''
            };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(mockParsed) }] } }]
          })
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(1000);

    // ─── Scenario 1: Multi-file upload + .xlsx parsing + role <select> + dashed dropzones ───
    const xlsxBuf = buildMinimalXlsxBuffer();
    await page.setInputFiles('#file-upload-input', [
      { name: '輪流停電測試.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: xlsxBuf },
      { name: '補充說明.txt', mimeType: 'text/plain', buffer: Buffer.from('補充文字內容測試', 'utf8') }
    ]);
    await page.waitForSelector('[data-upload-role-select]', { timeout: 10000 });
    const roleSelects = await page.locator('[data-upload-role-select]').count();
    assert(roleSelects === 2, `Expected 2 uploaded file role selects, got ${roleSelects}`);

    // Switch first file role from source -> basis using explicit <select>
    const firstRoleSel = page.locator('[data-upload-role-select]').first();
    await firstRoleSel.selectOption('basis');
    await page.waitForTimeout(200);
    const updatedRole = await page.locator('[data-upload-role-select]').first().inputValue();
    assert(updatedRole === 'basis', `Expected role select to persist as 'basis', got '${updatedRole}'`);

    // Verify DOM order: 隨文附件 above 檢核依據
    const attBeforeBasis = await page.evaluate(() => {
      const att = document.getElementById('attachment-upload-section');
      const basis = document.getElementById('reference-basis-section');
      if (!att || !basis) return false;
      return Boolean(att.compareDocumentPosition(basis) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert(attBeforeBasis, 'Expected #attachment-upload-section BEFORE #reference-basis-section');

    // Verify dashed dropzones exist and synthetic DragEvent('drop') adds EXACTLY 1 item (no bubbling double-add)
    assert((await page.locator('#basis-dropzone').count()) === 1, 'Missing #basis-dropzone');
    assert((await page.locator('#attachment-dropzone').count()) === 1, 'Missing #attachment-dropzone');
    await page.evaluate(() => {
      const fireDrop = (id, name, text) => {
        const dt = new DataTransfer();
        dt.items.add(new File([text], name, { type: 'text/plain' }));
        const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
        document.getElementById(id)?.dispatchEvent(ev);
      };
      fireDrop('basis-dropzone', '拖拉依據.txt', '測試依據內容');
      fireDrop('attachment-dropzone', '拖拉附件.txt', '測試附件內容');
    });
    await page.waitForTimeout(400);
    const basisCount = await page.locator('#basis-files-list-container [data-remove-basis]').count();
    const attCount = await page.locator('#attachment-list-container [data-remove-attachment]').count();
    assert(basisCount === 1, `Expected 1 basis file after single drop (no double-add), got ${basisCount}`);
    assert(attCount === 1, `Expected 1 attachment file after single drop (no double-add), got ${attCount}`);

    // Verify dropping legacy .doc displays specific reason and preserves existing 2 files
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['legacy binary'], '舊版測試.doc', { type: 'application/msword' }));
      const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      document.getElementById('file-dropzone')?.dispatchEvent(ev);
    });
    await page.waitForTimeout(300);
    const toastMsgText = await page.textContent('#toast-msg');
    assert(
      toastMsgText.includes('.doc') && toastMsgText.includes('.docx') && !toastMsgText.includes('檔案解析發生異常'),
      `Expected specific .doc/.docx parse error toast, got '${toastMsgText}'`
    );
    const preservedCount = await page.locator('[data-upload-role-select]').count();
    assert(preservedCount === 2, `Expected 2 uploaded files preserved after .doc error, got ${preservedCount}`);
    console.log('PASS [1/5]: Multi-file upload, .xlsx parsing, role <select>, order swap, single-drop & .doc error reason');

    // ─── Scenario 2: Official tab — 4 forms (default letter), distinct samples, revision template, cards & diff ───
    const subtypeCount = await page.locator('[data-official-subtype]').count();
    assert(subtypeCount === 4, `Expected 4 official subtype buttons (no 自動判斷), got ${subtypeCount}`);
    assert((await page.locator('#btn-load-brief-example').count()) === 0, 'Expected #btn-load-brief-example removed');
    const letterCls = await page.getAttribute('[data-official-subtype="letter"]', 'class');
    assert(letterCls.includes('font-semibold'), 'Expected letter form selected by default');

    await page.click('#btn-load-sample');
    const sampleLetter = await page.inputValue('#document-text');
    await page.click('[data-official-subtype="meeting_notice"]');
    await page.click('#btn-load-sample');
    const sampleMeeting = await page.inputValue('#document-text');
    assert(sampleLetter !== sampleMeeting, 'Expected different sample text per official form type');
    await page.click('[data-official-subtype="letter"]');

    await page.click('#btn-load-revision-template');
    const tplText = await page.inputValue('#document-text');
    assert(tplText.includes('以舊檔變更生稿'), 'Revision template did not load');

    await page.click('#run-audit-btn');
    await page.waitForSelector('#company-form-editor-container textarea', { timeout: 10000 });

    // Confirm .xlsx was parsed as structured Chinese cells (not raw binary PK)
    const sentPrompt = JSON.stringify(lastAiRequestBody || {});
    assert(sentPrompt.includes('測試輪流停電組別A'), 'Expected parsed .xlsx cell text in AI request payload');
    assert(!sentPrompt.includes('PK\\u0003\\u0004'), 'Raw ZIP binary leaked into AI request payload');
    const officialSchema = lastAiRequestBody?.generationConfig?.responseSchema || {};
    assert(Array.isArray(officialSchema.required) && officialSchema.required.includes('companyForm'), 'Expected companyForm required in official responseSchema');
    assert(officialSchema.required.includes('reviewRecommendation'), 'Expected reviewRecommendation required in official responseSchema');
    assert(officialSchema.required.includes('topCriticalFindings'), 'Expected topCriticalFindings required in official responseSchema');
    assert(!officialSchema.properties?.reviewSheet, 'Expected reviewSheet omitted from official responseSchema');
    assert((await page.textContent('#audit-status-badge')).includes('總體結論：修正後發文'), 'Expected unified official conclusion badge');
    assert(!(await page.locator('#review-top-findings-box').evaluate(el => el.classList.contains('hidden'))), 'Expected top findings card visible in Official mode');
    assert((await page.textContent('#review-top-findings-box')).includes('關鍵修訂重點'), 'Expected official key revision points heading');
    assert(!(await page.content()).includes('涵蓋 14124 蘇花'), 'Expected work tab subtitle removed');

    // Confirm letter defaults exportIncludeInternalNote unchecked
    const includeInternalChecked = await page.isChecked('#chk-export-include-internal');
    assert(includeInternalChecked === false, 'Expected #chk-export-include-internal unchecked by default for letter');

    // Inline edit a field card and trigger per-field copy button
    const subjectField = page.locator('[data-company-field-idx]').nth(3);
    await subjectField.fill('檢送修正後測試計畫書（E2E已編輯），請查照。');
    assert((await subjectField.inputValue()).includes('E2E已編輯'), 'Inline field edit failed');
    await page.locator('[data-copy-form-field="3"]').click();
    await page.waitForTimeout(200);

    // Switch to Issues tab and verify Revision Diff Table renders
    await page.click('#tab-btn-issues');
    await page.waitForSelector('#revision-diff-card table', { timeout: 5000 });
    const diffText = await page.textContent('#revision-diff-card');
    assert(diffText.includes('沿用') && diffText.includes('異動'), 'Revision diff badges missing');
    console.log('PASS [2/5]: Official 5 forms, .xlsx AI payload check, inline field editing & revision diff table');

    // ─── Scenario 3: Review tab — default 通案模式, default-open spec box, dark contrast & mobile zero-overflow ───
    await page.click('#mode-btn-review');
    await page.waitForSelector('#spec-filter-project-input', { timeout: 10000 });
    await page.waitForTimeout(300);
    // Verify mode description removed and Tender Spec Library open by default
    assert((await page.locator('#mode-description').count()) === 0, 'Expected #mode-description removed');
    assert(await page.locator('#tender-specs-box').evaluate(el => Boolean(el.open)), 'Expected #tender-specs-box open by default');
    // Verify dark-mode active tab color resolves to brand-300 (#6ee7b7), not dark green fallback
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.waitForTimeout(300);
    const darkNavColor = await page.evaluate(() => getComputedStyle(document.getElementById('mode-btn-review')).color);
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.waitForTimeout(200);
    assert(darkNavColor === 'rgb(110, 231, 183)', `Expected dark-mode active nav rgb(110, 231, 183), got '${darkNavColor}'`);
    // Verify mobile 390px has zero horizontal overflow on Review tab
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const mobileOverflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(mobileOverflowPx <= 0, `Expected 0px mobile horizontal overflow on Review, got +${mobileOverflowPx}px`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);
    // Files uploaded in Official must NOT leak into Review; extras section must be hidden
    assert((await page.locator('[data-upload-role-select]').count()) === 0, 'Expected uploaded files isolated per tab');
    assert(await page.locator('#official-extras-group').evaluate(el => el.classList.contains('hidden')), 'Expected extras group hidden in Review mode');
    assert((await page.textContent('#tab-label-improved')).includes('計畫審查意見表'), 'Expected engineering tab label in Review mode');

    // Verify default state is 通案模式 (no project pre-selected)
    const defaultFilterVal = await page.inputValue('#spec-filter-project-input');
    assert(defaultFilterVal.includes('不套用標案'), `Expected default filter '不套用標案', got '${defaultFilterVal}'`);
    assert((await page.textContent('#tender-specs-count')).includes('通案模式'), 'Expected 通案模式 badge before picking a project');

    // Open dropdown, verify first option is 不套用標案, then pick 測試標案A
    await page.click('#spec-filter-project-input');
    await page.waitForSelector('#spec-filter-project-menu:not(.hidden)', { timeout: 5000 });
    const firstOptText = await page.locator('#spec-filter-project-menu [data-pick-spec-project]').first().textContent();
    assert(firstOptText.includes('不套用標案'), `Expected first dropdown option to be 不套用標案, got '${firstOptText}'`);
    await page.locator('#spec-filter-project-menu [data-pick-spec-project="測試標案A"]').click();
    await page.waitForSelector('#tender-specs-current-title', { timeout: 5000 });

    const titleAfterLoad = await page.textContent('#tender-specs-current-title');
    assert(titleAfterLoad.includes('已套用 2 / 2 份'), `Expected auto-apply '2 / 2' after selecting project, got '${titleAfterLoad}'`);
    assert(await page.locator('#tender-specs-list').evaluate(el => el.classList.contains('hidden')), 'Expected spec list collapsed by default');

    // Build Stage 1 baseline and verify UI updates to 已建審查基準
    await page.waitForSelector('#btn-build-project-baseline', { timeout: 5000 });
    await page.click('#btn-build-project-baseline');
    await page.waitForFunction(
      () => (document.getElementById('tender-baseline-panel')?.textContent || '').includes('已建審查基準'),
      { timeout: 10000 }
    );

    await page.click('#btn-toggle-spec-list-expand');
    assert(!(await page.locator('#tender-specs-list').evaluate(el => el.classList.contains('hidden'))), 'Expected spec list visible after expand');
    await page.click('#btn-clear-all-project-specs');
    assert((await page.textContent('#tender-specs-current-title')).includes('已套用 0 / 2 份'), 'Expected 0 / 2 after clear all');
    await page.click('#btn-select-all-project-specs');
    assert((await page.textContent('#tender-specs-current-title')).includes('已套用 2 / 2 份'), 'Expected 2 / 2 after select all');

    // Run Review Stage 2 sample and assert required schema, top 3 findings box, NO blank box above reviewSheet & status badge
    await page.click('#btn-load-sample');
    await page.click('#run-audit-btn');
    await page.waitForSelector('#review-sheet-editor-container table', { timeout: 10000 });
    const reviewSchema = lastAiRequestBody?.generationConfig?.responseSchema || {};
    assert(Array.isArray(reviewSchema.required) && reviewSchema.required.includes('reviewSheet'), 'Expected reviewSheet required in review responseSchema');
    assert(reviewSchema.required.includes('reviewRecommendation'), 'Expected reviewRecommendation required in review responseSchema');
    assert(reviewSchema.required.includes('topCriticalFindings'), 'Expected topCriticalFindings required in review responseSchema');
    assert(
      Array.isArray(reviewSchema.properties?.reviewSheet?.required) && reviewSchema.properties.reviewSheet.required.includes('items'),
      'Expected reviewSheet.items required in review responseSchema'
    );
    assert(!reviewSchema.properties?.companyForm, 'Expected companyForm omitted from review responseSchema');
    assert(await page.locator('#improved-text-box').evaluate(el => el.classList.contains('hidden')), 'Expected #improved-text-box hidden when review sheet is rendered');
    assert(await page.locator('#improved-header-row').evaluate(el => el.classList.contains('hidden')), 'Expected duplicate header row hidden when review sheet is rendered');
    assert(!(await page.locator('#review-top-findings-box').evaluate(el => el.classList.contains('hidden'))), 'Expected #review-top-findings-box visible in Review mode');
    assert((await page.textContent('#review-top-findings-box')).includes('品管人員違規兼任'), 'Expected top critical findings rendered');
    assert((await page.textContent('#audit-status-badge')).includes('退回重送'), 'Expected 退回重送 status badge');

    // Run Review a second time where AI omits reviewSheet — verify frontend fallback still renders the 4-column table
    await page.click('#run-audit-btn');
    await page.waitForTimeout(400);
    await page.waitForSelector('#review-sheet-editor-container table tbody tr[data-review-row]', { timeout: 10000 });
    const fallbackRows = await page.locator('#review-sheet-editor-container table tbody tr[data-review-row]').count();
    assert(fallbackRows >= 1, `Expected fallback reviewSheet rows >= 1, got ${fallbackRows}`);
    assert(await page.locator('#improved-text-box').evaluate(el => el.classList.contains('hidden')), 'Expected #improved-text-box hidden on review fallback');
    assert((await page.textContent('#audit-status-badge')).includes('退回重送'), 'Expected 退回重送 badge on review fallback');
    console.log('PASS [3/5]: Review default 通案模式, Stage 1 baseline, required schema, top 3 findings & fallback reviewSheet UI');

    // Return to Official briefly to verify uploaded files were preserved
    await page.click('#mode-btn-official');
    assert((await page.locator('[data-upload-role-select]').count()) === 2, 'Expected Official uploaded files preserved on return');

    // ─── Scenario 4: Minutes tab — dual format switcher, strict proofread, action items, chat refinement & memo->letter ───
    await page.click('#mode-btn-minutes');
    await page.waitForSelector('#minutes-format-tabs:not(.hidden)', { timeout: 5000 });
    const formalCls = await page.getAttribute('[data-minutes-format="formal"]', 'class');
    assert(formalCls.includes('font-semibold'), 'Expected formal minutes format selected by default');
    await page.click('[data-minutes-format="company_memo"]');
    const memoCls = await page.getAttribute('[data-minutes-format="company_memo"]', 'class');
    assert(memoCls.includes('font-semibold'), 'Expected company_memo format active after click');

    // Verify strict proofread checkbox visible & zero overflow at 390px
    assert(!(await page.locator('#strict-proofread-wrap').evaluate(el => el.classList.contains('hidden'))), 'Expected #strict-proofread-wrap visible in Minutes');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const minOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(minOverflow <= 0, `Expected 0px mobile overflow on Minutes with strict checkbox, got +${minOverflow}px`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);

    await page.check('#strict-proofread-checkbox');
    await page.click('#btn-load-sample');
    await page.click('#run-audit-btn');
    await page.waitForSelector('#minutes-action-items-card:not(.hidden)', { timeout: 10000 });
    const minutesPromptStr = JSON.stringify(lastAiRequestBody || {});
    assert(minutesPromptStr.includes('嚴格校對模式'), 'Expected strictProofread directive in AI request when checked');
    const minutesSchema = lastAiRequestBody?.generationConfig?.responseSchema || {};
    assert(Array.isArray(minutesSchema.required) && minutesSchema.required.includes('actionItems'), 'Expected actionItems required in minutes responseSchema');
    assert((await page.textContent('#minutes-action-items-card')).includes('提送修正後光纖鏈路測試報告'), 'Expected extracted action item rendered');
    assert(!(await page.locator('#chat-refinement-panel').evaluate(el => el.classList.contains('hidden'))), 'Expected AI chat refinement visible in Minutes mode');
    assert(!(await page.locator('#procurement-note-box').evaluate(el => el.classList.contains('hidden'))), 'Expected procurementNote box visible when triggered');

    // Verify converting company_memo -> letter works cleanly (no longer blocked by hidden #improved-text-box)
    await page.click('#btn-minutes-to-letter');
    await page.waitForSelector('#letter-from-minutes-banner:not(.hidden)', { timeout: 10000 });
    console.log('PASS [4/5]: Minutes dual format, strict proofread, actionItems, chat refinement & memo->letter fix');

    // ─── Scenario 5: Permissions tab — Token usage switcher (月/季/年), default-hidden Email toggle, sort & 390px overflow ───
    await page.click('#mode-btn-permissions');
    await page.waitForSelector('#permissions-table-body table tbody tr[data-edit-user]', { timeout: 10000 });

    const permTableDefaultText = await page.textContent('#permissions-table-body');
    assert(!permTableDefaultText.includes('alice@example.com'), 'Expected Email column hidden by default in Permissions table');
    assert(permTableDefaultText.includes('125.4K'), 'Expected monthly token usage 125.4K rendered by default');
    assert(permTableDefaultText.includes('自備 4.2K'), 'Expected separate custom key badge rendered');
    assert((await page.textContent('#perm-usage-team-summary')).includes('本月'), 'Expected team summary for 本月');

    // Toggle Email column on & off
    await page.click('#btn-toggle-perm-email');
    await page.waitForTimeout(150);
    assert((await page.textContent('#permissions-table-body')).includes('alice@example.com'), 'Expected Email column visible after clicking toggle');
    assert((await page.textContent('#btn-toggle-perm-email-label')).includes('隱藏 Email'), 'Expected toggle label switched to 隱藏 Email');
    await page.click('#btn-toggle-perm-email');
    await page.waitForTimeout(150);
    assert(!(await page.textContent('#permissions-table-body')).includes('alice@example.com'), 'Expected Email column hidden again after second toggle');

    // Switch period: quarter -> year
    await page.click('[data-perm-usage-period="quarter"]');
    await page.waitForTimeout(150);
    assert((await page.textContent('#permissions-table-body')).includes('380K'), 'Expected quarterly token usage 380K');
    assert((await page.textContent('#perm-usage-team-summary')).includes('本季'), 'Expected team summary for 本季');

    await page.click('[data-perm-usage-period="year"]');
    await page.waitForTimeout(150);
    assert((await page.textContent('#permissions-table-body')).includes('1.42M'), 'Expected yearly token usage 1.42M');
    assert((await page.textContent('#perm-usage-team-summary')).includes('本年'), 'Expected team summary for 本年');

    // Sort by tokenUsage (first click sorts desc -> 王小明 first)
    await page.click('[data-sort-perm="tokenUsage"]');
    await page.waitForTimeout(150);
    const firstPermRowText = await page.locator('#permissions-table-body tbody tr').first().textContent();
    assert(firstPermRowText.includes('王小明'), `Expected highest token consumer 王小明 first after sort, got '${firstPermRowText}'`);

    // Mobile 390px overflow check on Permissions tab
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const permOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(permOverflow <= 0, `Expected 0px mobile overflow on Permissions tab, got +${permOverflow}px`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);
    console.log('PASS [5/6]: Permissions tab token usage (月/季/年), hidden Email toggle, sort & mobile zero-overflow');

    // ─── Scenario 6: Projects tab — headcount tooltip, 「前月達成差」, AI Chat right-edge alignment & 3440px screenshot ───
    const screenshotDir = process.env.CAPTURE_SCREENSHOT_DIR || '';
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
    }
    const assertRightAlignedToContent = async (selector, workspaceId, label) => {
      const check = await page.evaluate(({ sel, wsId }) => {
        const el = document.querySelector(sel);
        const ws = document.getElementById(wsId);
        if (!el || !ws) return { ok: false, reason: 'missing element' };
        const er = el.getBoundingClientRect();
        const wr = ws.getBoundingClientRect();
        const cs = getComputedStyle(ws);
        const contentRight = wr.right - parseFloat(cs.paddingRight || '0');
        const diff = Math.abs(contentRight - er.right);
        return {
          ok: diff <= 28 && er.left > window.innerWidth * 0.4,
          diff: Math.round(diff),
          elLeft: Math.round(er.left),
          elRight: Math.round(er.right),
          contentRight: Math.round(contentRight),
          vw: window.innerWidth
        };
      }, { sel: selector, wsId: workspaceId });
      assert(check.ok, `Expected ${label} (${selector}) aligned to ${workspaceId} right edge at ${check.vw}px: ${JSON.stringify(check)}`);
    };

    await page.click('#mode-btn-projects');
    await page.waitForSelector('#projects-dashboard-body table tbody tr[data-open-project]', { timeout: 10000 });

    // Hover headcount pill and verify instant breakdown tooltip (no duplicate native title tooltip)
    await page.hover('#projects-headcount-pill');
    await page.waitForTimeout(250);
    const pillNativeTitle = await page.getAttribute('#projects-headcount-pill', 'title');
    assert(!pillNativeTitle, `Expected no native title attribute on #projects-headcount-pill, got '${pillNativeTitle}'`);
    const hcTipText = await page.textContent('#projects-headcount-tooltip');
    assert(
      hcTipText.includes('14124 蘇花') && hcTipText.includes('正職 25 人、臨時 10 人') && hcTipText.includes('13120 南迴') && hcTipText.includes('正職 12 人、臨時 5 人'),
      `Expected employment breakdown tooltip content, got '${hcTipText}'`
    );
    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, 'verify_projects_tooltip_1440.png'), fullPage: false });
    }

    const projTableText = await page.textContent('#projects-dashboard-body');
    assert(projTableText.includes('前月達成差'), 'Expected 前月達成差 column header in Projects table');
    assert(!projTableText.includes('前月認列差'), 'Expected 前月認列差 removed from Projects table');
    assert(projTableText.includes('+100.0 萬'), 'Expected positive MoM profit diff +100.0 萬 for 13120');
    assert(projTableText.includes('-250.0 萬'), 'Expected negative MoM profit diff -250.0 萬 for 14124');

    // First click on momProfitDiff sorts desc -> 13120 (+100.0 萬) first
    await page.click('[data-sort-proj="momProfitDiff"]');
    await page.waitForTimeout(150);
    const firstProjRowText = await page.locator('#projects-dashboard-body tbody tr').first().textContent();
    assert(firstProjRowText.includes('13120'), `Expected 13120 first after sorting momProfitDiff desc, got '${firstProjRowText}'`);

    // Verify simplified tooltip on +100.0 萬 cell: 前月達成值 X → 本月 Y
    const momTooltip = await page.locator('#projects-dashboard-body td[title^="前月達成值"]').first().getAttribute('title');
    assert(momTooltip && momTooltip.includes('前月達成值') && momTooltip.includes('→ 本月'), `Expected concise MoM tooltip, got '${momTooltip}'`);

    // Open AI Chat drawer & verify minimal layout + right alignment at 1440px
    await page.click('#btn-open-project-chat');
    await page.waitForSelector('#project-chat-drawer:not(.hidden)', { timeout: 5000 });
    await assertRightAlignedToContent('#fab-project-chat', 'projects-workspace', 'Project AI FAB');
    await assertRightAlignedToContent('#project-chat-drawer', 'projects-workspace', 'Project AI Drawer');
    assert((await page.locator('#project-chat-scope-badge').count()) === 0, 'Expected #project-chat-scope-badge removed');
    assert((await page.locator('#project-chat-quick-chips').count()) === 0, 'Expected #project-chat-quick-chips removed');
    assert((await page.textContent('#project-chat-focus-bar')).includes('計畫：'), 'Expected label 計畫：');
    const focusOptText = await page.textContent('#project-chat-focus-select');
    assert(focusOptText.includes('全部計畫（2 案）') && !focusOptText.includes('全部授權計畫'), `Expected option 全部計畫（2 案）, got '${focusOptText}'`);

    // Verify Zhuyin IME Enter guard blocks premature send right after compositionend
    await page.fill('#project-chat-input', '請問 13120 前月達成差？');
    await page.evaluate(() => {
      const el = document.getElementById('project-chat-input');
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(80);
    assert(!(await page.textContent('#project-chat-messages')).includes('300.0 萬元'), 'Expected IME cooldown to block premature Enter send');

    // After cooldown (>120ms), pressing Enter sends normally
    await page.waitForTimeout(160);
    await page.press('#project-chat-input', 'Enter');
    await page.waitForTimeout(300);
    assert((await page.textContent('#project-chat-messages')).includes('300.0 萬元'), 'Expected AI chat reply rendered after IME-safe Enter');

    // Wide-screen (1920px, 2560px, 3440px) adaptive root font-size + content-right-aligned FAB & OPENED drawer
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForTimeout(150);
    const fs1920 = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    assert(fs1920 >= 17.5, `Expected >=17.5px root font-size at 1920px, got ${fs1920}px`);
    await page.setViewportSize({ width: 2560, height: 1440 });
    await page.waitForTimeout(150);
    const wideCheck = await page.evaluate(() => {
      const rootFs = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const containerRect = document.getElementById('projects-workspace')?.getBoundingClientRect();
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      return { rootFs, overflow, containerWidth: containerRect ? containerRect.width : 0 };
    });
    assert(wideCheck.rootFs >= 19, `Expected >=19px root font-size at 2560px, got ${wideCheck.rootFs}px`);
    assert(wideCheck.overflow <= 0, `Expected 0px overflow at 2560px, got +${wideCheck.overflow}px`);
    assert(wideCheck.containerWidth >= 2300, `Expected fluid wide container >=2300px at 2560px, got ${wideCheck.containerWidth}px`);
    await assertRightAlignedToContent('#project-chat-drawer', 'projects-workspace', 'Project AI Drawer');

    await page.setViewportSize({ width: 3440, height: 1440 });
    await page.waitForTimeout(250);
    await assertRightAlignedToContent('#fab-project-chat', 'projects-workspace', 'Project AI FAB');
    await assertRightAlignedToContent('#project-chat-drawer', 'projects-workspace', 'Project AI Drawer');
    if (screenshotDir) {
      await page.mouse.move(10, 10);
      await page.waitForTimeout(100);
      await page.screenshot({ path: path.join(screenshotDir, 'verify_projects_drawer_3440.png'), fullPage: false });
    }

    // Mobile 390px overflow check with drawer open and closed
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const projDrawerOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(projDrawerOverflow <= 0, `Expected 0px mobile overflow with project chat drawer open, got +${projDrawerOverflow}px`);
    await page.click('#btn-close-project-chat');
    await page.waitForTimeout(150);
    const projOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(projOverflow <= 0, `Expected 0px mobile overflow on Projects tab, got +${projOverflow}px`);

    // Verify exact desktop nav tab order: 工作、公文、紀錄、審查、計畫、考核、權限
    await page.setViewportSize({ width: 1440, height: 900 });
    const navOrder = await page.evaluate(() =>
      Array.from(document.querySelectorAll('nav[aria-label="審核模式"] button')).map(b => b.textContent.trim())
    );
    assert(
      JSON.stringify(navOrder) === JSON.stringify(['工作', '公文', '紀錄', '審查', '計畫', '考核', '權限']),
      `Expected nav order [工作,公文,紀錄,審查,計畫,考核,權限], got ${JSON.stringify(navOrder)}`
    );

    // Scenario 6b: Appraisal tab (115 Q4 baseline, 1st/last required comments, ROC selects, right-edge drawer)
    await page.click('#mode-btn-appraisal');
    await page.waitForSelector('#q-ranking-tbody tr', { timeout: 10000 });
    const qYearVal = await page.inputValue('#q-sel-year');
    const qQuarterOpts = await page.evaluate(() => Array.from(document.querySelectorAll('#q-sel-quarter option')).map(o => o.value));
    assert(qYearVal === '2026', `Expected default appraisal year 2026 (民國 115 年), got '${qYearVal}'`);
    assert(JSON.stringify(qQuarterOpts) === JSON.stringify(['4']), `Expected only Q4 offered for 115 年, got ${JSON.stringify(qQuarterOpts)}`);

    const qText = await page.textContent('#appraisal-panel-quarterly');
    assert(
      qText.includes('已逾截止日鎖定') && qText.includes('手動重新開放') && qText.includes('第 1 名・必填') && qText.includes('最後一名・必填'),
      'Expected locked banner, reopen btn & 1st/last required badges in Appraisal tab'
    );
    // Verify submit blocks when 1st/last required comments are blank
    await page.click('#btn-q-submit');
    await page.waitForTimeout(200);
    const reqToast = await page.textContent('#toast-msg');
    assert(reqToast.includes('必填'), `Expected required comment toast on submit, got '${reqToast}'`);
    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, 'verify_appraisal_quarterly_1440.png'), fullPage: false });
    }

    // Verify dynamic reorder moves required badges properly
    await page.click('[data-q-down="0"]');
    await page.waitForTimeout(150);
    const row0TextAfter = await page.locator('#q-ranking-tbody tr').nth(0).textContent();
    assert(row0TextAfter.includes('陳大華') && row0TextAfter.includes('第 1 名・必填'), 'Expected 陳大華 promoted to rank 1 with required badge');
    const row1TextAfter = await page.locator('#q-ranking-tbody tr').nth(1).textContent();
    assert(row1TextAfter.includes('王小明') && !row1TextAfter.includes('必填'), 'Expected middle row 王小明 to have NO required badge');

    // Open Appraisal AI Helper drawer at 3440px and assert right alignment
    await page.click('#btn-open-appraisal-chat');
    await page.waitForSelector('#appraisal-chat-drawer:not(.hidden)', { timeout: 5000 });
    await page.setViewportSize({ width: 3440, height: 1440 });
    await page.waitForTimeout(250);
    await assertRightAlignedToContent('#fab-appraisal-chat', 'appraisal-workspace', 'Appraisal AI FAB');
    await assertRightAlignedToContent('#appraisal-chat-drawer', 'appraisal-workspace', 'Appraisal AI Drawer');
    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, 'verify_appraisal_drawer_3440.png'), fullPage: false });
    }
    await page.click('#btn-close-appraisal-chat');

    // Evidence sub-tab: verify ROC Year+Month selects, ZERO native date/month inputs, and 115/1-9 show —
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click('#appraisal-subtab-evidence');
    await page.waitForSelector('#ev-pdf-year', { timeout: 5000 });
    const nativeCount = await page.locator('input[type="date"], input[type="month"]').count();
    assert(nativeCount === 0, `Expected 0 native <input type="date|month">, got ${nativeCount}`);
    const evText = await page.textContent('#appraisal-panel-evidence');
    assert(evText.includes('尚未開評') && evText.includes('民國 115 年'), 'Expected ROC year & 尚未開評 legend in Evidence tab');
    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, 'verify_appraisal_evidence_1440.png'), fullPage: false });
    }

    await page.click('#appraisal-subtab-awards');
    await page.waitForSelector('#form-add-award', { timeout: 5000 });

    // Phase 2: Annual Calibration & 4-Column Anti-Bias Reviews (Admin Only)
    await page.click('#appraisal-subtab-annual');
    await page.waitForSelector('#ann-ranking-tbody tr', { timeout: 5000 });
    const annText = await page.textContent('#appraisal-panel-annual');
    assert(
      annText.includes('全組共用考績合併校正總表') && annText.includes('王小明') && annText.includes('林南迴') && annText.includes('在職 9 月') && annText.includes('跨案前段邊界對照'),
      'Expected calibration table, partial leave badge & boundary cases in Annual tab'
    );
    // Live dual-parameter recalculation: change 14124 complexity from 4 -> 6 -> calibrated score 82 -> 84
    await page.fill('#ann-w-14124-c', '6');
    await page.dispatchEvent('#ann-w-14124-c', 'change');
    await page.waitForTimeout(150);
    assert((await page.locator('#ann-ranking-tbody tr').first().textContent()).includes('84.0'), 'Expected live calibrated score updated to 84.0');
    // Reset back to 4 before screenshot
    await page.fill('#ann-w-14124-c', '4');
    await page.dispatchEvent('#ann-w-14124-c', 'change');
    await page.waitForTimeout(150);

    // Edit & save 1st employee's comment -> verify 已手改受保護 badge
    const majTa = page.locator('[data-ann-field="alice@ceci.com.tw|majorContributions"]');
    await majTa.fill('副理微調：完成隧道照明改善與重大異常排解 2 起，全年零逾期交付。');
    await page.locator('[data-ann-save-one="alice@ceci.com.tw"]').click();
    await page.waitForTimeout(250);
    assert((await page.textContent('#ann-reviews-list')).includes('已手改受保護'), 'Expected 已手改受保護 badge after saving annual review');

    // Verify zero native date/month inputs on Annual tab & capture 1440px / 3440px / 390px screenshots
    const annualNativeDates = await page.locator('#appraisal-panel-annual input[type="date"], #appraisal-panel-annual input[type="month"]').count();
    assert(annualNativeDates === 0, `Expected 0 native date/month inputs on Annual tab, got ${annualNativeDates}`);
    if (screenshotDir) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(screenshotDir, 'verify_appraisal_annual_1440.png'), fullPage: false });
      await page.setViewportSize({ width: 3440, height: 1440 });
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(screenshotDir, 'verify_appraisal_annual_3440.png'), fullPage: false });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const annOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(annOverflow <= 0, `Expected 0px mobile overflow on Annual tab, got +${annOverflow}px`);
      await page.screenshot({ path: path.join(screenshotDir, 'verify_appraisal_annual_mobile_390.png'), fullPage: false });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(150);
    }

    await page.click('#appraisal-subtab-settings');
    await page.waitForSelector('#form-appraisal-settings', { timeout: 5000 });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const appraisalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(appraisalOverflow <= 0, `Expected 0px mobile overflow on Appraisal tab, got +${appraisalOverflow}px`);
    if (screenshotDir) {
      await page.click('#appraisal-subtab-quarterly');
      await page.waitForTimeout(200);
      await page.evaluate(() => {
        document.getElementById('toast-container')?.classList.add('hidden');
      });
      await page.screenshot({ path: path.join(screenshotDir, 'verify_mobile_390.png'), fullPage: false });
      await page.evaluate(() => {
        document.getElementById('toast-container')?.classList.remove('hidden');
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);
    console.log('PASS [6/7]: Headcount tooltip, content-right-aligned FAB/drawers (1440/3440px), 115 Q4 baseline, 1st/last required comments & ROC selects');

    // ─── Scenario 7: Clean CSP, runtime errors & assets ───
    const domViolations = await page.evaluate(() => window.__cspViolations || []);
    for (const v of domViolations) cspViolations.push(v);

    if (cspViolations.length > 0 || pageErrors.length > 0 || failedAssets.length > 0) {
      console.error('PASS [7/7] FAILED — CSP / runtime / asset issues detected:');
      if (cspViolations.length > 0) console.error('CSP violations:', JSON.stringify(cspViolations, null, 2));
      if (pageErrors.length > 0) console.error('Page errors:', JSON.stringify(pageErrors, null, 2));
      if (failedAssets.length > 0) console.error('Failed assets:', JSON.stringify(failedAssets, null, 2));
      process.exitCode = 1;
    } else {
      console.log('PASS [7/7]: No CSP violations, uncaught JS errors, or failed CSS/JS/font assets detected.');
    }
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch(err => {
  console.error('E2E smoke check failed:', err);
  process.exit(1);
});
