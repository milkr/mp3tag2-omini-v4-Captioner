const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = 3001;

// Configure multer for file uploads (7MB limit due to API base64 restriction - base64 encoding increases size by ~33% and API has 10MB limit)
const MAX_FILE_SIZE = 7 * 1024 * 1024; // 7MB
const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: MAX_FILE_SIZE }
});

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// 标签转换的 prompt 模板
const TAG_EXTRACTION_PROMPT = `你将收到一段由音频模型生成的"音频描述"（可能中英混杂）。请只依据该描述做抽取与归类，不要补充未提及的信息；不确定就填 "unknown"。对关键结论给出 conf（0~1）。

【一级分类规则（MECE，互斥且穷尽）】
- 歌曲：有人声演唱（歌词/演唱/人声/主唱/说唱/合唱/vocal/lyrics/rap/singer）
- 配乐：无人声（纯音乐/instrumental/配乐/background music/soundtrack/cinematic/score）
- 判定优先级：有明确人声演唱证据 → 歌曲；明确无人声 → 配乐

【二级分类规则】
- 若一级=歌曲 → 二级为"音乐风格"，如：流行(Pop)、摇滚(Rock)、电子(Electronic)、R&B、嘻哈(Hip-Hop)、民谣(Folk)、爵士(Jazz)、古典(Classical)、乡村(Country)、金属(Metal)、朋克(Punk)、灵魂(Soul)、雷鬼(Reggae)、布鲁斯(Blues)、拉丁(Latin)、世界音乐(World)等
- 若一级=配乐 → 二级为"使用场景"，如：游戏配乐、影视配乐、广告配乐、短视频配乐、播客配乐、有声书配乐、冥想/放松、运动健身、婚礼/庆典、教育/培训等

【配乐使用场景映射】
- commercials/advertising/TV ads/marketing/promo/corporate → 广告配乐
- film/movie/trailer/documentary/cinematic/soundtrack/score → 影视配乐
- game/gaming/gameplay/battle/menu/explore → 游戏配乐
- vlog/short video/social media/TikTok → 短视频配乐
- podcast/talk show → 播客配乐
- meditation/relaxation/spa/yoga → 冥想/放松
- 以上都没有但仍是配乐 → 其他

【标签抽取规范】
- 尽量输出中文标签；必要时可在中文后加英文括号，如：氛围音乐(ambient)
- BPM/拍号/调号/大小调：描述里有就抽取；没有就 unknown（不要猜）
- 情绪标签≤6、乐器≤8、使用场景≤5

【反推提示词规范】
- 根据分析结果，反推出"如果要用 AI 音乐生成工具生成这首音频，应该写什么提示词"
- 中文提示词：自然语言描述，包含风格、情绪、乐器、节奏等关键信息，≤200字
- 英文提示词：适用于 Suno/Udio 等工具的 style prompt，≤200字符，只用描述中出现或能严格推出的信息

【输出格式（必须严格遵守）】
1) 第一段：先输出"一个完整 JSON 对象"，不要用\`\`\`包裹，不要加任何前缀或解释
2) JSON 结束后，换行输出分隔行：-----可读版-----
3) 第二段：输出"可读版"（Markdown），内容必须与 JSON 一致，不得新增未在 JSON/描述中出现的信息
4) 可读版里把 unknown 用"未识别/未提及"表达；空数组用"无/未识别"表达
5) 置信度文字映射（可读版使用）：
   conf≥0.90=极高；0.75-0.89=较高；0.60-0.74=中等；0.40-0.59=较低；<0.40=低

【JSON 结构（字段不可缺，可为 unknown/空数组）】
{
  "一级分类": {
    "类型": "歌曲|配乐",
    "conf": 0,
    "有人声": true,
    "判定依据": "string"
  },
  "二级分类": {
    "分类维度": "音乐风格|使用场景",
    "标签": [{"tag": "string", "conf": 0}]
  },
  "标签": {
    "使用场景": [{"tag": "string", "conf": 0}],
    "情绪": [{"tag": "string", "conf": 0}],
    "音乐参数": {
      "BPM": {"值": "number|range|unknown", "conf": 0},
      "拍号": {"值": "4/4|3/4|6/8|unknown", "conf": 0},
      "调号": {"值": "C|D#m|unknown", "conf": 0},
      "大小调": {"值": "大调|小调|unknown", "conf": 0},
      "乐器": [{"tag": "string", "conf": 0}],
      "人声": {"唱法": "流行唱|说唱|吟唱|合唱|气声|unknown", "conf": 0},
      "语言": {"tag": "中文|英文|日文|无歌词|unknown", "conf": 0},
      "能量": {"值": "低|中低|中|中高|高|unknown", "conf": 0},
      "质感": [{"tag": "lofi|干净|复古|电影感|空灵|温暖|unknown", "conf": 0}]
    }
  },
  "反推提示词": {
    "中文": "string",
    "英文": "string"
  },
  "备注": ["string"]
}

【可读版输出结构（Markdown，固定这些小节标题）】
- 一句话结论（用 1 句总结：一级分类 + 二级分类 + 核心情绪）
- 分类（一级分类 → 二级分类，展示判定依据）
- 标签
  - 使用场景
  - 情绪
  - 音乐参数（BPM、拍号、调号、大小调、乐器、人声、语言、能量、质感）
- 反推提示词（中文 + 英文）
- 备注（把不确定点用 1-2 条列出来）

【音频描述】
`;

// 调用文本模型进行标签抽取
async function extractTags(apiKey, audioDescription) {
  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.01,
    messages: [
      {
        role: 'user',
        content: TAG_EXTRACTION_PROMPT + audioDescription
      }
    ]
  };

  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();

  if (data.error || !response.ok) {
    throw new Error(data.error?.message || 'Tag extraction failed');
  }

  return data.choices?.[0]?.message?.content || '';
}

// API endpoint to analyze audio
app.post('/api/analyze', upload.single('audio'), async (req, res) => {
  const apiKey = req.headers['x-api-key'];

  if (!apiKey) {
    return res.status(400).json({ error: 'API Key is required' });
  }

  if (!req.file) {
    return res.status(400).json({ error: 'Audio file is required' });
  }

  // Check file size (base64 encoding adds ~33% overhead, API limit is 10MB)
  if (req.file.size > MAX_FILE_SIZE) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({
      error: `文件太大 (${(req.file.size / 1024 / 1024).toFixed(1)}MB)，请上传小于 7MB 的音频文件`
    });
  }

  const prompt = req.body.prompt || '';
  const enableTagExtraction = req.body.enableTagExtraction === 'true';

  try {
    // Read the uploaded file and convert to base64
    const filePath = req.file.path;
    const fileBuffer = fs.readFileSync(filePath);
    const base64Audio = fileBuffer.toString('base64');

    const ext = path.extname(req.file.originalname).toLowerCase();

    // Build request body for Qwen-Omni (OpenAI compatible API, stream required)
    const model = req.body.model || 'qwen3-omni-flash';
    const audioFormat = ext.replace('.', ''); // e.g. 'mp3', 'wav', 'flac'

    // Determine mime type for data URL
    const mimeTypes = {
      '.mp3': 'audio/mp3',
      '.wav': 'audio/wav',
      '.flac': 'audio/flac',
      '.m4a': 'audio/m4a',
      '.ogg': 'audio/ogg',
      '.aac': 'audio/aac'
    };
    const mimeType = mimeTypes[ext] || 'audio/mp3';

    // Build content array - use data URL format for base64 audio
    const content = [
      {
        type: 'input_audio',
        input_audio: {
          data: `data:${mimeType};base64,${base64Audio}`,
          format: audioFormat
        }
      }
    ];
    if (prompt.trim()) {
      content.push({ type: 'text', text: prompt });
    }

    const requestBody = {
      model: model,
      messages: [
        {
          role: 'user',
          content: content
        }
      ],
      modalities: ['text'],
      temperature: 0.01,
      stream: true,
      stream_options: { include_usage: true }
    };

    // Step 1: Call Qwen-Omni to get audio description (streaming required)
    const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody)
    });

    // Clean up uploaded file
    fs.unlinkSync(filePath);

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return res.status(response.status || 400).json({
        error: errorData.error?.message || errorData.message || 'API request failed',
        details: errorData
      });
    }

    // Parse SSE stream to collect full text response
    const responseText = await response.text();
    let audioDescription = '';
    let usage = null;

    for (const line of responseText.split('\n')) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      try {
        const chunk = JSON.parse(line.slice(6));
        if (chunk.choices?.[0]?.delta?.content) {
          audioDescription += chunk.choices[0].delta.content;
        }
        if (chunk.usage) {
          usage = chunk.usage;
        }
      } catch (e) {
        // skip unparseable lines
      }
    }

    if (!audioDescription) audioDescription = 'No response';

    // Step 2: If tag extraction is enabled, call text model to extract tags
    let structuredTags = null;
    let readableVersion = null;
    let tagUsage = null;

    if (enableTagExtraction) {
      try {
        const tagResult = await extractTags(apiKey, audioDescription);

        // Parse the result - split by "-----可读版-----"
        const separator = '-----可读版-----';
        if (tagResult.includes(separator)) {
          const parts = tagResult.split(separator);
          structuredTags = parts[0].trim();
          readableVersion = parts[1].trim();
        } else {
          structuredTags = tagResult;
          readableVersion = null;
        }
      } catch (tagError) {
        console.error('Tag extraction error:', tagError);
        structuredTags = `标签提取失败: ${tagError.message}`;
      }
    }

    res.json({
      success: true,
      audioDescription: audioDescription,
      structuredTags: structuredTags,
      readableVersion: readableVersion,
      usage: usage
    });

  } catch (error) {
    // Clean up uploaded file on error
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }

    console.error('Error:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// Create uploads directory if not exists
if (!fs.existsSync('uploads')) {
  fs.mkdirSync('uploads');
}

// Create public directory if not exists
if (!fs.existsSync('public')) {
  fs.mkdirSync('public');
}

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
