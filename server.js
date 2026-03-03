const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load .env file
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf-8').split('\n').forEach(line => {
    const match = line.match(/^\s*([\w]+)\s*=\s*(.+?)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  });
}

const app = express();
const PORT = 3001;

// --- Library storage helpers ---
const LIBRARY_PATH = path.join(__dirname, 'data', 'library.json');

function readLibrary() {
  if (!fs.existsSync(LIBRARY_PATH)) return { version: 1, items: [] };
  const raw = fs.readFileSync(LIBRARY_PATH, 'utf-8');
  return JSON.parse(raw);
}

function writeLibrary(lib) {
  const dir = path.dirname(LIBRARY_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(LIBRARY_PATH, JSON.stringify(lib, null, 2), 'utf-8');
}

function extractLibraryFields(structuredTagsStr) {
  const defaults = {
    primaryType: 'unknown',
    primaryTypeConf: 0,
    secondaryDimension: 'unknown',
    secondaryTags: [],
    moodTags: [],
    instrumentTags: []
  };
  try {
    let str = structuredTagsStr.trim();
    if (str.startsWith('```')) str = str.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    const data = JSON.parse(str);
    if (data['一级分类']) {
      defaults.primaryType = data['一级分类']['类型'] || 'unknown';
      defaults.primaryTypeConf = data['一级分类']['conf'] || 0;
    }
    if (data['二级分类']) {
      defaults.secondaryDimension = data['二级分类']['分类维度'] || 'unknown';
      defaults.secondaryTags = (data['二级分类']['标签'] || []).filter(t => t.tag && t.tag !== 'unknown');
    }
    if (data['标签']) {
      defaults.moodTags = (data['标签']['情绪'] || []).filter(t => t.tag && t.tag !== 'unknown');
      if (data['标签']['音乐参数']) {
        defaults.instrumentTags = (data['标签']['音乐参数']['乐器'] || []).filter(t => t.tag && t.tag !== 'unknown');
      }
    }
  } catch (e) {
    console.error('Failed to extract library fields:', e.message);
  }
  return defaults;
}

// Configure multer for file uploads (7MB limit due to API base64 restriction - base64 encoding increases size by ~33% and API has 10MB limit)
const MAX_FILE_SIZE = 7 * 1024 * 1024; // 7MB
const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: MAX_FILE_SIZE }
});

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// 描述优化的 prompt 模板（带标签版，歌曲）
const DESC_OPT_PROMPT_SONG = `你将收到一段由音频模型生成的"原始音频描述"，以及一份已分析好的"结构化标签 JSON"。请基于这两份材料，写出一段口语化的音乐介绍。

【语气】像朋友推荐一首歌时的口吻——自然、有温度、不端着，但也不浮夸。避免翻译腔和乐评腔。

【结构：3段，每段2-4句】
- 第1段：这是一首什么风格的歌，整体给人什么感觉（情绪基调）
- 第2段：人声和演唱是什么样的（唱法、声线、歌词传达的意境），编曲上有什么亮点（乐器、音色、节奏）
- 第3段：听这首歌的感受——它能带来什么样的情绪体验或画面感

【重要约束】
- 风格、情绪、乐器等判断必须与标签 JSON 保持一致，不要自行发挥
- 不要写"适合XX场景使用"，场景信息由标签区域承担
- 不要反问、不要末尾引导语、不要加前缀或编号
- 直接输出3段文字，用空行分隔`;

// 描述优化的 prompt 模板（带标签版，配乐）
const DESC_OPT_PROMPT_BGM = `你将收到一段由音频模型生成的"原始音频描述"，以及一份已分析好的"结构化标签 JSON"。请基于这两份材料，写出一段口语化的音乐介绍。

【语气】像朋友推荐一段好听的纯音乐时的口吻——自然、有画面感，但不过度文艺。避免翻译腔。

【结构：3段，每段2-4句】
- 第1段：这是什么类型的纯音乐/配乐，整体营造了什么样的氛围
- 第2段：乐器编排和音色质感的特点——用了哪些乐器、声音层次怎么铺开的、有什么听觉上的亮点
- 第3段：适合用在什么场景，能给画面或内容带来什么样的情绪加成

【重要约束】
- 风格、情绪、乐器等判断必须与标签 JSON 保持一致，不要自行发挥
- 不要反问、不要末尾引导语、不要加前缀或编号
- 直接输出3段文字，用空行分隔`;

// 描述优化的 prompt 模板（无标签降级版）
const DESC_OPT_PROMPT_FALLBACK = `你将收到一段由音频模型生成的"原始音频描述"。请将其改写为更口语化、结构化的表达。

【语气】像朋友推荐音乐时的口吻——自然、有温度，避免翻译腔和乐评腔。

【结构：3段，每段2-4句】
- 第1段：这是什么类型的音乐，整体感觉如何
- 第2段：编曲和声音的特点（乐器、情绪、演唱方式等亮点）
- 第3段：听感体验——能带来什么样的情绪或画面感

【重要约束】
- 不要反问、不要末尾引导语、不要加前缀或编号
- 直接输出3段文字，用空行分隔

【原始描述】`;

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
- 所有标签必须只输出中文，禁止出现英文、禁止加英文括号。如：只写"沉思"不写"contemplative（沉思的）"，只写"原声吉他"不写"原声吉他(Acoustic Guitar)"
- BPM/拍号/调号/大小调：描述里有就抽取；没有就 unknown（不要猜）
- 情绪标签≤6、乐器≤8、使用场景≤5

【反推提示词规范】
- 根据分析结果，反推出"如果要用 AI 音乐生成工具（Suno）生成这首音频，应该写什么提示词"
- 中文提示词：自然语言描述，包含风格、情绪、乐器、节奏等关键信息，≤200字
- 英文提示词：适用于 Suno/Udio 等工具的 style prompt，≤200字符，只用描述中出现或能严格推出的信息

【反推提示词v2规范】（基于 Suno 官方 GETI 法则）
- 严格遵循 GETI 法则：G (流派) + E (情绪/能量) + T (质感/乐器) + I (意图/结构/风格/速度)

- 英文v2格式（逗号分隔，严格按 GETI 顺序）：
  - G (Genre 流派): [Primary Genre], [Sub-genre] 如: Pop, Synth-pop / Rock, Alternative
  - E (Energy 情绪/能量): [Mood/Vibe] 如: Upbeat, Melancholic, Chill, Energetic
  - T (Texture 质感/乐器): [Instrument 1], [Instrument 2], [Timbre] 如: Synth, Electric guitar, Polished
  - I (Intent 意图/结构/风格/速度): [Structure], [Vocals], [Style], [Tempo] 如: Catchy melody, Female vocals, Modern production, Mid-tempo

- 英文v2示例（注意 Tempo 在最后）：
  - Pop, Synth-pop, Upbeat, Synth, Electric guitar, Polished, Catchy melody, Female vocals, Mid-tempo
  - Rock, Alternative, Melancholic, Electric guitar, Drums, Raw, Male vocals, Gritty, Slow
  - Electronic, House, Energetic, Synth, Bass, Driving beat, Instrumental, Club-ready, Fast

- 中文v2：对应英文的中文说明，按 GETI 结构描述
  - 格式：[主类型]·[子类型]，[情绪]，[乐器1]+[乐器2]，[质感]，[结构特征]，[人声类型]，[制作风格]，[速度]
  - 示例：流行·合成器流行，欢快积极，合成器+电吉他，精致音质，抓耳旋律，女声，现代制作，中速
  - 速度选项：慢速/中速/快速/快节奏/缓速 (Slow/Mid-tempo/Fast/Driving beat/Gradual)

- 注意事项：
  - 逗号分隔，每个标签首字母大写
  - 流派优先（G在前），情绪次之（E第二），乐器质感第三（T第三），结构意图速度最后（I最后，Tempo放在I末尾）
  - 只使用音频描述中明确提及或可严格推断的信息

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
  "反推提示词v2": {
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
- 反推提示词v2（Suno 专业版：中文 + 英文）
- 备注（把不确定点用 1-2 条列出来）

【音频描述】
`;

// 调用文本模型进行描述优化
async function optimizeDescription(apiKey, audioDescription, structuredTags) {
  // 构建 prompt：有标签时根据歌曲/配乐选分支，无标签时用降级版
  let prompt;
  if (structuredTags) {
    try {
      let tagStr = structuredTags.trim();
      if (tagStr.startsWith('```')) tagStr = tagStr.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      const tagData = JSON.parse(tagStr);
      const primaryType = tagData['一级分类']?.['类型'];
      const templatePrompt = primaryType === '配乐' ? DESC_OPT_PROMPT_BGM : DESC_OPT_PROMPT_SONG;
      prompt = templatePrompt + `\n\n【原始描述】\n${audioDescription}\n\n【结构化标签】\n${tagStr}`;
    } catch (e) {
      // JSON 解析失败，降级
      prompt = DESC_OPT_PROMPT_FALLBACK + audioDescription;
    }
  } else {
    prompt = DESC_OPT_PROMPT_FALLBACK + audioDescription;
  }

  const requestBody = {
    model: 'qwen-plus',
    temperature: 0.3,
    messages: [
      {
        role: 'user',
        content: prompt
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
    throw new Error(data.error?.message || 'Description optimization failed');
  }

  return data.choices?.[0]?.message?.content || '';
}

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

// Check if server has a default API key configured
app.get('/api/check-key', (req, res) => {
  res.json({ hasKey: !!process.env.DASHSCOPE_API_KEY });
});

// API endpoint to analyze audio
app.post('/api/analyze', upload.single('audio'), async (req, res) => {
  const apiKey = req.headers['x-api-key'] || process.env.DASHSCOPE_API_KEY;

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

    // Step 3: Optimize description (always enabled)
    let optimizedDescription = null;
    try {
      optimizedDescription = await optimizeDescription(apiKey, audioDescription, structuredTags);
    } catch (optError) {
      console.error('Description optimization error:', optError);
      optimizedDescription = null; // 失败时不返回，保持响应简洁
    }

    res.json({
      success: true,
      audioDescription: audioDescription,
      optimizedDescription: optimizedDescription,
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

// Create data directory if not exists
if (!fs.existsSync('data')) {
  fs.mkdirSync('data');
}

// --- Library API endpoints ---

// POST /api/library - Add entry (auto-save after analysis)
app.post('/api/library', (req, res) => {
  try {
    const { filename, duration, bpm, key, scale, audioDescription, optimizedDescription, structuredTags, readableVersion } = req.body;
    if (!filename || !structuredTags) {
      return res.status(400).json({ error: 'filename and structuredTags are required' });
    }

    const fields = extractLibraryFields(structuredTags);
    const lib = readLibrary();

    // Deduplicate by filename: update existing entry
    const existingIdx = lib.items.findIndex(i => i.filename === filename);
    const entry = {
      id: existingIdx >= 0 ? lib.items[existingIdx].id : crypto.randomUUID(),
      filename,
      addedAt: new Date().toISOString(),
      duration: duration || 0,
      bpm: bpm || null,
      key: key || null,
      scale: scale || null,
      ...fields,
      optimizedDescription: optimizedDescription || '',
      audioDescription: audioDescription || '',
      structuredTags,
      readableVersion: readableVersion || ''
    };

    if (existingIdx >= 0) {
      lib.items[existingIdx] = entry;
    } else {
      lib.items.push(entry);
    }

    writeLibrary(lib);
    res.json({ success: true, id: entry.id });
  } catch (error) {
    console.error('Library save error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/library - List/query entries
app.get('/api/library', (req, res) => {
  try {
    const lib = readLibrary();
    let items = lib.items;

    const { primaryType, secondaryTag, mood, instrument, minDuration, maxDuration } = req.query;

    if (primaryType) {
      items = items.filter(i => i.primaryType === primaryType);
    }
    if (secondaryTag) {
      items = items.filter(i => i.secondaryTags.some(t => t.tag === secondaryTag));
    }
    if (mood) {
      items = items.filter(i => i.moodTags.some(t => t.tag === mood));
    }
    if (instrument) {
      items = items.filter(i => i.instrumentTags.some(t => t.tag === instrument));
    }
    if (minDuration) {
      items = items.filter(i => i.duration >= Number(minDuration));
    }
    if (maxDuration) {
      items = items.filter(i => i.duration <= Number(maxDuration));
    }

    res.json({ success: true, items, total: items.length });
  } catch (error) {
    console.error('Library query error:', error);
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/library/:id - Remove entry
app.delete('/api/library/:id', (req, res) => {
  try {
    const lib = readLibrary();
    const idx = lib.items.findIndex(i => i.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: 'Not found' });
    lib.items.splice(idx, 1);
    writeLibrary(lib);
    res.json({ success: true });
  } catch (error) {
    console.error('Library delete error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/library/facets - Get available filter options
app.get('/api/library/facets', (req, res) => {
  try {
    const lib = readLibrary();
    const facets = {
      primaryTypes: [],
      songStyles: [],
      usageScenes: [],
      moods: [],
      instruments: []
    };
    const sets = {
      primaryTypes: new Set(),
      songStyles: new Set(),
      usageScenes: new Set(),
      moods: new Set(),
      instruments: new Set()
    };

    lib.items.forEach(item => {
      if (item.primaryType && item.primaryType !== 'unknown') sets.primaryTypes.add(item.primaryType);
      item.secondaryTags?.forEach(t => {
        if (item.primaryType === '歌曲') sets.songStyles.add(t.tag);
        else if (item.primaryType === '配乐') sets.usageScenes.add(t.tag);
      });
      item.moodTags?.forEach(t => sets.moods.add(t.tag));
      item.instrumentTags?.forEach(t => sets.instruments.add(t.tag));
    });

    facets.primaryTypes = [...sets.primaryTypes];
    facets.songStyles = [...sets.songStyles];
    facets.usageScenes = [...sets.usageScenes];
    facets.moods = [...sets.moods];
    facets.instruments = [...sets.instruments];

    res.json({ success: true, facets });
  } catch (error) {
    console.error('Library facets error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
