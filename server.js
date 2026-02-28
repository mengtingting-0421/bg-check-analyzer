const express = require('express');
const multer = require('multer');
const axios = require('axios');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = 3000;

// 智谱 GLM-OCR API 配置
const API_KEY = '08ad3145eb4e47b7881e5b9b4ef9b7e9.fcVIYrkuRpuTml0i';
const API_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';

// 中间件配置
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// 文件上传配置（存储到内存，避免磁盘操作）
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('只支持 PDF 文件格式'), false);
    }
  },
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB
  },
});

// 教育信息提取的系统提示词
const EDUCATION_EXTRACTION_PROMPT = `你是一个专业的HR数据处理助手。请仔细分析这份背景调查报告，精准提取候选人的教育经历信息。

提取规则：
1. 学校名称：提取报告中显示的就读院校全称
2. 学历层次：提取对应的学历级别（如大专、本科、硕士、博士等）
   - 特别注意：仅针对"本科"学历，必须严格区分"全日制"与"非全日制"：
     * 若报告中写明"普通统招"、"普通全日制"、"统招全日制"等 → 记为"本科-全日制"
     * 若写明"成人教育"、"自考"、"网络教育"、"函授"、"成人高考"等 → 记为"本科-非全日制"
     * 若完全无法判断本科性质 → 记为"本科-未注明"
   - 除本科外的其他学历（大专、硕士、博士等）：只需输出学历级别名称，无需区分是否全日制

输出格式（严格遵守，每条学历占一行，不输出任何多余的解释文字）：
学校名称：[学校全称]；学历层次：[学历及全日制情况]

如果报告中没有找到任何教育经历信息，只输出：
未找到教育经历信息

请直接输出结果，不要有任何前言、说明或注释。`;

/**
 * 调用 GLM-OCR API 解析 PDF 并提取教育信息
 * @param {Buffer} pdfBuffer - PDF 文件的 Buffer
 * @returns {Promise<string>} 提取到的教育信息文本
 */
async function extractEducationFromPDF(pdfBuffer) {
  const base64PDF = pdfBuffer.toString('base64');

  const requestBody = {
    model: 'glm-4v-plus-0111',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            file: {
              base64_image: base64PDF,
              file_format: 'pdf',
            },
          },
          {
            type: 'text',
            text: EDUCATION_EXTRACTION_PROMPT,
          },
        ],
      },
    ],
    temperature: 0.1, // 低温度确保输出稳定一致
    max_tokens: 2000,
  };

  // 解析 JWT 格式的 API Key，生成 Authorization token
  const [id, secret] = API_KEY.split('.');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', sign_type: 'SIGN' })).toString('base64url');
  const timestamp = Math.floor(Date.now() / 1000);
  const exp = timestamp + 3600;
  const payload = Buffer.from(JSON.stringify({ api_key: id, exp, timestamp })).toString('base64url');

  const crypto = require('crypto');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64url');

  const token = `${header}.${payload}.${signature}`;

  const response = await axios.post(API_BASE_URL, requestBody, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    timeout: 120000, // 120秒超时（PDF 处理可能较慢）
  });

  const content = response.data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('API 返回数据格式异常');
  }

  return content.trim();
}

// ========================
// API 路由
// ========================

// 健康检查
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: '背调报告教育信息提取服务正常运行', timestamp: new Date().toISOString() });
});

// 单文件分析
app.post('/api/analyze', upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: '请上传 PDF 文件' });
    }

    console.log(`[分析] 开始处理文件: ${req.file.originalname} (${(req.file.size / 1024).toFixed(1)} KB)`);

    const result = await extractEducationFromPDF(req.file.buffer);

    console.log(`[分析] 文件处理完成: ${req.file.originalname}`);
    console.log(`[结果]\n${result}`);

    res.json({
      success: true,
      filename: req.file.originalname,
      result,
    });
  } catch (error) {
    console.error(`[错误] 文件处理失败:`, error.message);

    // 详细的错误信息
    let errorMsg = '文件解析失败，请重试';
    if (error.response) {
      errorMsg = `API 错误 (${error.response.status}): ${JSON.stringify(error.response.data)}`;
    } else if (error.message) {
      errorMsg = error.message;
    }

    res.status(500).json({ success: false, error: errorMsg });
  }
});

// 批量文件分析
app.post('/api/analyze-batch', upload.array('pdfs', 20), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, error: '请至少上传一个 PDF 文件' });
    }

    console.log(`[批量分析] 开始处理 ${req.files.length} 个文件`);

    // 并发处理（最多 3 个并发，避免 API 频率限制）
    const results = [];
    const CONCURRENT_LIMIT = 3;

    for (let i = 0; i < req.files.length; i += CONCURRENT_LIMIT) {
      const batch = req.files.slice(i, i + CONCURRENT_LIMIT);
      const batchResults = await Promise.all(
        batch.map(async (file) => {
          try {
            console.log(`[批量] 处理: ${file.originalname}`);
            const result = await extractEducationFromPDF(file.buffer);
            return { success: true, filename: file.originalname, result };
          } catch (err) {
            console.error(`[批量] 失败: ${file.originalname}`, err.message);
            return { success: false, filename: file.originalname, error: err.message };
          }
        })
      );
      results.push(...batchResults);
    }

    res.json({ success: true, total: req.files.length, results });
  } catch (error) {
    console.error('[批量错误]', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 错误处理中间件
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ success: false, error: '文件大小超过 50MB 限制' });
  }
  if (err.message === '只支持 PDF 文件格式') {
    return res.status(400).json({ success: false, error: err.message });
  }
  console.error('[未处理错误]', err);
  res.status(500).json({ success: false, error: '服务器内部错误' });
});

// 启动服务器
app.listen(PORT, () => {
  console.log(`\n🚀 背调报告教育信息提取服务已启动`);
  console.log(`📍 访问地址: http://localhost:${PORT}`);
  console.log(`🔑 API Key: ${API_KEY.substring(0, 8)}...`);
  console.log(`⏰ 启动时间: ${new Date().toLocaleString('zh-CN')}\n`);
});
