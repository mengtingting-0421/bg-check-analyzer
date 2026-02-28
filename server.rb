# encoding: utf-8
# 背调报告教育信息提取系统 - Ruby 后端服务器
# 经过验证的 API 流程：上传 PDF -> GET 文件文本 -> GLM-4-Flash 对话

require 'webrick'
require 'net/http'
require 'net/https'
require 'json'
require 'base64'
require 'openssl'
require 'uri'
require 'securerandom'

PORT       = 3000
API_KEY    = '08ad3145eb4e47b7881e5b9b4ef9b7e9.fcVIYrkuRpuTml0i'
FILES_URL  = 'https://open.bigmodel.cn/api/paas/v4/files'
CHAT_URL   = 'https://open.bigmodel.cn/api/paas/v4/chat/completions'

EDUCATION_PROMPT = <<~PROMPT
你是一个专业的HR数据处理助手。请仔细分析以下文档内容，精准提取候选人的教育经历信息。

提取规则：
1. 学校名称：提取就读院校全称
2. 学历层次：提取学历级别（大专、本科、硕士、博士等）
   - 仅针对"本科"学历，严格区分"全日制"与"非全日制"：
     * "普通统招"、"普通全日制"、"统招全日制" → 本科-全日制
     * "成人教育"、"自考"、"网络教育"、"函授"、"成人高考" → 本科-非全日制
     * 无法判断 → 本科-未注明
   - 其他学历（大专、硕士、博士）只需输出学历级别名称

输出格式（每条占一行，不输出多余文字）：
学校名称：[学校全称]；学历层次：[学历]

如未找到教育经历，只输出：未找到教育经历信息
PROMPT

# ==================== JWT 鉴权 ====================
def generate_token(api_key)
  parts   = api_key.split('.')
  id      = parts[0]
  secret  = parts[1..].join('.')
  header  = Base64.urlsafe_encode64(JSON.dump({'alg'=>'HS256','sign_type'=>'SIGN'}), padding: false)
  ts      = Time.now.to_i
  payload = Base64.urlsafe_encode64(JSON.dump({'api_key'=>id,'exp'=>ts+3600,'timestamp'=>ts}), padding: false)
  sig     = Base64.urlsafe_encode64(OpenSSL::HMAC.digest('SHA256',secret,"#{header}.#{payload}"), padding: false)
  "#{header}.#{payload}.#{sig}"
end

def make_http(url_str, timeout: 120)
  uri  = URI.parse(url_str)
  http = Net::HTTP.new(uri.host, uri.port)
  http.use_ssl = true
  http.verify_mode = OpenSSL::SSL::VERIFY_PEER
  http.read_timeout = timeout
  http.open_timeout = 30
  [http, uri]
end

# ==================== Step 1: 上传 PDF ====================
def upload_pdf(pdf_bytes, token)
  bd = "Bound#{SecureRandom.hex(8)}"

  body = "--#{bd}\r\nContent-Disposition: form-data; name=\"purpose\"\r\n\r\nfile-extract\r\n".b +
         "--#{bd}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"report.pdf\"\r\nContent-Type: application/pdf\r\n\r\n".b +
         pdf_bytes +
         "\r\n--#{bd}--\r\n".b

  http, uri = make_http(FILES_URL)
  req = Net::HTTP::Post.new(uri.path)
  req['Authorization'] = "Bearer #{token}"
  req['Content-Type']  = "multipart/form-data; boundary=#{bd}"
  req.body = body

  resp   = http.request(req)
  result = JSON.parse(resp.body)
  $stdout.puts "[上传] #{resp.code}: #{resp.body[0..200]}"
  $stdout.flush

  unless resp.code == '200' && result['id']
    raise "PDF上传失败(#{resp.code}): #{result.dig('error','message') || resp.body[0..200]}"
  end
  result['id']
end

# ==================== Step 2: 获取文件文本内容 ====================
def get_file_content(file_id, token)
  http, uri = make_http("#{FILES_URL}/#{file_id}/content")
  req = Net::HTTP::Get.new(uri.path)
  req['Authorization'] = "Bearer #{token}"

  resp   = http.request(req)
  result = JSON.parse(resp.body)
  $stdout.puts "[提取文本] #{resp.code}: content长度=#{result['content'].to_s.length}"
  $stdout.flush

  unless resp.code == '200' && result['content']
    raise "文件内容提取失败(#{resp.code}): #{result.dig('error','message') || resp.body[0..200]}"
  end

  # 确保内容为 UTF-8
  result['content'].to_s.encode('UTF-8', invalid: :replace, undef: :replace)
end

# ==================== Step 3: GLM-4-Flash 提取教育信息 ====================
def extract_education(file_content, token)
  prompt = EDUCATION_PROMPT + "\n\n===文档内容开始===\n" + file_content[0..10000] + "\n===文档内容结束==="

  payload = {
    'model'    => 'glm-4-flash',
    'messages' => [{'role'=>'user','content'=>prompt}],
    'temperature' => 0.05,
    'max_tokens'  => 1000
  }

  http, uri = make_http(CHAT_URL, timeout: 120)
  req = Net::HTTP::Post.new(uri.path)
  req['Authorization'] = "Bearer #{token}"
  req['Content-Type']  = 'application/json'
  req.body = JSON.dump(payload)

  resp   = http.request(req)
  result = JSON.parse(resp.body)
  $stdout.puts "[对话] #{resp.code}: #{resp.body[0..300]}"
  $stdout.flush

  unless resp.code == '200'
    raise "GLM对话失败(#{resp.code}): #{result.dig('error','message') || resp.body[0..300]}"
  end

  content = result.dig('choices', 0, 'message', 'content')
  raise "GLM无返回内容" unless content
  content.strip
end

# ==================== 主流程 ====================
def analyze_pdf(pdf_bytes)
  token        = generate_token(API_KEY)
  file_id      = upload_pdf(pdf_bytes, token)
  file_content = get_file_content(file_id, token)
  extract_education(file_content, token)
end

# ==================== Multipart 解析 ====================
def parse_multipart(body_bin, boundary_str)
  sep = "--#{boundary_str}".b

  body_bin.split(sep).each do |part|
    part = part.dup.force_encoding('ASCII-8BIT')
    div  = part.index("\r\n\r\n".b)
    next unless div

    hdr_utf = part[0, div].encode('UTF-8', 'ASCII-8BIT', invalid: :replace, undef: :replace)
    next unless hdr_utf.include?('Content-Disposition')
    next unless hdr_utf.include?('filename=') || hdr_utf.include?('name="pdf"')

    data = part[(div + 4)..].force_encoding('ASCII-8BIT')
    data = data.sub(/\r\n--[^\r\n]*[\r\n]*\z/nm, '')
    data = data.sub(/--\z/nm, '')

    fname = hdr_utf[/filename="([^"]+)"/, 1] || 'report.pdf'
    return [data, fname]
  end

  [nil, nil]
end

# ==================== HTTP Server ====================
server = WEBrick::HTTPServer.new(
  Port:         PORT,
  DocumentRoot: File.join(__dir__, 'public'),
  Logger:       WEBrick::Log.new($stdout, WEBrick::Log::INFO),
  AccessLog:    []
)

server.mount_proc('/api/health') do |_req, res|
  res['Content-Type']                = 'application/json; charset=utf-8'
  res['Access-Control-Allow-Origin'] = '*'
  res.body = JSON.dump({'status'=>'ok','message'=>'服务正常运行','timestamp'=>Time.now.iso8601})
end

server.mount_proc('/api/analyze') do |req, res|
  res['Content-Type']                = 'application/json; charset=utf-8'
  res['Access-Control-Allow-Origin'] = '*'
  res['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
  res['Access-Control-Allow-Headers'] = 'Content-Type'

  if req.request_method == 'OPTIONS'
    res.status = 200; res.body = ''; next
  end

  unless req.request_method == 'POST'
    res.status = 405
    res.body = JSON.dump({'success'=>false,'error'=>'仅支持POST'})
    next
  end

  begin
    ct = req['Content-Type'].to_s
    unless ct.include?('multipart/form-data')
      res.status = 400
      res.body = JSON.dump({'success'=>false,'error'=>'请上传 PDF 文件'})
      next
    end

    boundary = ct[/boundary=([^\s;]+)/, 1]
    unless boundary
      res.status = 400
      res.body = JSON.dump({'success'=>false,'error'=>'无法解析 boundary'})
      next
    end

    raw_body = req.body.dup.force_encoding('ASCII-8BIT')
    pdf_bytes, filename = parse_multipart(raw_body, boundary)

    unless pdf_bytes && pdf_bytes.bytesize > 100
      res.status = 400
      res.body = JSON.dump({'success'=>false,'error'=>'未接收到有效 PDF 数据'})
      next
    end

    $stdout.puts "[处理] #{filename} (#{(pdf_bytes.bytesize/1024.0).round(1)} KB)"
    $stdout.flush

    result = analyze_pdf(pdf_bytes)

    $stdout.puts "[完成]\n#{result}"
    $stdout.flush

    res.body = JSON.dump({'success'=>true,'filename'=>filename,'result'=>result})

  rescue => e
    $stdout.puts "[错误] #{e.message}\n#{e.backtrace.first(3).join("\n")}"
    $stdout.flush
    res.status = 500
    res.body = JSON.dump({'success'=>false,'error'=>e.message})
  end
end

trap('INT')  { server.shutdown }
trap('TERM') { server.shutdown }

$stdout.puts "\n背调报告教育信息提取服务已启动 - 访问: http://localhost:#{PORT}"
$stdout.flush
server.start
