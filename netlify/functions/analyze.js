// netlify/functions/analyze.js
// 背调报告教育信息提取 - Netlify Serverless Function
// 使用 Node.js 内置模块，无需 npm install
// 经过实测验证的 API 链路：上传 PDF → GET 文件文本 → GLM-4-Flash 提取

const https = require('https');
const crypto = require('crypto');

const API_KEY = process.env.ZHIPU_API_KEY || '08ad3145eb4e47b7881e5b9b4ef9b7e9.fcVIYrkuRpuTml0i';
const GLM_HOST = 'open.bigmodel.cn';

const EDUCATION_PROMPT = `你是一个专业的HR数据处理助手。请仔细分析以下背景调查报告文档内容，精准提取候选人的教育经历信息。

提取规则：
1. 学校名称：提取就读院校全称
2. 学历层次：提取学历级别（大专、本科、硕士、博士等）
   - 仅针对"本科"学历，严格区分：
     * "普通统招"、"普通全日制"、"统招全日制" → 本科-全日制
     * "成人教育"、"自考"、"网络教育"、"函授"、"成人高考" → 本科-非全日制
     * 无法判断 → 本科-未注明
   - 其他学历（大专、硕士、博士）只需输出学历名称

输出格式（每条一行，不输出多余文字）：
学校名称：[学校全称]；学历层次：[学历]

如未找到教育经历，只输出：未找到教育经历信息`;

// ==================== JWT 鉴权 ====================
function generateToken(apiKey) {
    const parts = apiKey.split('.');
    const id = parts[0];
    const secret = parts.slice(1).join('.');

    const header = Buffer.from(JSON.stringify({ alg: 'HS256', sign_type: 'SIGN' })).toString('base64url');
    const ts = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ api_key: id, exp: ts + 3600, timestamp: ts })).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');

    return `${header}.${payload}.${sig}`;
}

// ==================== HTTPS 辅助函数 ====================
function httpsRequest(method, path, headers, body) {
    return new Promise((resolve, reject) => {
        const opts = { hostname: GLM_HOST, path, method, headers };
        const req = https.request(opts, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

// ==================== Multipart 解析 ====================
// Netlify 会将二进制请求体 base64 编码，event.isBase64Encoded = true
function parseMultipart(bodyBuffer, boundary) {
    const sep = Buffer.from(`--${boundary}`);
    const CRLF2 = Buffer.from('\r\n\r\n');

    let offset = 0;
    while (offset < bodyBuffer.length) {
        const sepPos = bodyBuffer.indexOf(sep, offset);
        if (sepPos < 0) break;

        const afterSep = sepPos + sep.length;
        // 检测结束标记 --boundary--
        if (bodyBuffer[afterSep] === 0x2d && bodyBuffer[afterSep + 1] === 0x2d) break;
        // 跳过 \r\n
        if (bodyBuffer[afterSep] !== 0x0d || bodyBuffer[afterSep + 1] !== 0x0a) {
            offset = afterSep; continue;
        }

        const partStart = afterSep + 2;
        const hdrEnd = bodyBuffer.indexOf(CRLF2, partStart);
        if (hdrEnd < 0) break;

        const hdr = bodyBuffer.slice(partStart, hdrEnd).toString('ascii');
        const contentStart = hdrEnd + 4;
        const nextSep = bodyBuffer.indexOf(sep, contentStart);
        const contentEnd = nextSep < 0 ? bodyBuffer.length : nextSep - 2;

        if (hdr.includes('filename=') || hdr.includes('name="pdf"')) {
            return bodyBuffer.slice(contentStart, contentEnd);
        }
        offset = nextSep < 0 ? bodyBuffer.length : nextSep;
    }
    return null;
}

// ==================== 三步 API 链路 ====================
async function analyzePDF(pdfBuffer) {
    const token = generateToken(API_KEY);

    // Step 1: 上传 PDF
    const bd = `NF${crypto.randomBytes(8).toString('hex')}`;
    const p1 = Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nfile-extract\r\n`);
    const p2h = Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="file"; filename="report.pdf"\r\nContent-Type: application/pdf\r\n\r\n`);
    const pft = Buffer.from(`\r\n--${bd}--\r\n`);
    const uploadBody = Buffer.concat([p1, p2h, pdfBuffer, pft]);

    const upResp = await httpsRequest('POST', '/api/paas/v4/files', {
        'Authorization': `Bearer ${token}`,
        'Content-Type': `multipart/form-data; boundary=${bd}`,
        'Content-Length': uploadBody.length,
    }, uploadBody);

    const upResult = JSON.parse(upResp.body);
    if (upResp.status !== 200 || !upResult.id) {
        throw new Error(`PDF上传失败(${upResp.status}): ${upResult.error?.message || upResp.body.slice(0, 200)}`);
    }
    const fileId = upResult.id;

    // Step 2: 获取文件文本内容
    const fcResp = await httpsRequest('GET', `/api/paas/v4/files/${fileId}/content`, {
        'Authorization': `Bearer ${token}`,
    });

    const fcResult = JSON.parse(fcResp.body);
    if (fcResp.status !== 200 || !fcResult.content) {
        throw new Error(`文件内容提取失败(${fcResp.status}): ${fcResult.error?.message || fcResp.body.slice(0, 200)}`);
    }
    const fileContent = fcResult.content;

    // Step 3: GLM-4-Flash 提取教育信息
    const chatPrompt = EDUCATION_PROMPT + '\n\n===文档内容===\n' + fileContent.slice(0, 10000);
    const chatBody = JSON.stringify({
        model: 'glm-4-flash',
        messages: [{ role: 'user', content: chatPrompt }],
        temperature: 0.05,
        max_tokens: 1000,
    });

    const chatResp = await httpsRequest('POST', '/api/paas/v4/chat/completions', {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(chatBody),
    }, chatBody);

    const chatResult = JSON.parse(chatResp.body);
    if (chatResp.status !== 200) {
        throw new Error(`GLM对话失败(${chatResp.status}): ${chatResult.error?.message || chatResp.body.slice(0, 200)}`);
    }

    const content = chatResult.choices?.[0]?.message?.content;
    if (!content) throw new Error('GLM 无返回内容');
    return content.trim();
}

// ==================== Netlify Handler ====================
const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
};

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: CORS, body: '' };
    }

    if (event.httpMethod !== 'POST') {
        return {
            statusCode: 405, headers: { ...CORS, 'Content-Type': 'application/json' },
            body: JSON.stringify({ success: false, error: '仅支持 POST' })
        };
    }

    try {
        const ct = event.headers['content-type'] || '';
        const bMatch = ct.match(/boundary=([^\s;]+)/);
        if (!bMatch) throw new Error('找不到 multipart boundary');

        // Netlify 对二进制 body 使用 base64 编码
        const bodyBuf = event.isBase64Encoded
            ? Buffer.from(event.body, 'base64')
            : Buffer.from(event.body || '', 'utf8');

        const pdfBuf = parseMultipart(bodyBuf, bMatch[1]);
        if (!pdfBuf || pdfBuf.length < 100) throw new Error('未接收到有效 PDF 数据');

        const result = await analyzePDF(pdfBuf);

        return {
            statusCode: 200,
            headers: { ...CORS, 'Content-Type': 'application/json' },
            body: JSON.stringify({ success: true, result }),
        };
    } catch (err) {
        return {
            statusCode: 500,
            headers: { ...CORS, 'Content-Type': 'application/json' },
            body: JSON.stringify({ success: false, error: err.message }),
        };
    }
};
