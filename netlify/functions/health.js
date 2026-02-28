// netlify/functions/health.js
exports.handler = async () => ({
    statusCode: 200,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify({ status: 'ok', message: '服务正常运行', timestamp: new Date().toISOString() }),
});
