# MP3Tag2-Omni

基于阿里云 Qwen-Omni 的音频标签分析工具。上传音频文件，自动提取结构化标签（一级分类、音乐风格、情绪、使用场景等）并反推 AI 音乐生成提示词。

## 功能特性

- **音频分析**：使用 Qwen-Omni 多模态模型理解音频内容
- **结构化标签**：
  - 一级分类：歌曲 / 配乐（MECE 原则）
  - 二级分类：歌曲 → 音乐风格，配乐 → 使用场景
  - 情绪标签、乐器标签
- **提示词反推**：生成中文自然语言提示词 + 英文 style prompt（适用于 Suno/Udio）
- **波形可视化**：集成 WaveSurfer.js，支持高潮/副歌检测
- **Markdown 渲染**：原始描述以格式化 Markdown 展示

## 安装

```bash
npm install
```

## 运行

```bash
npm start
```

服务启动后访问 http://localhost:3001

## 使用方法

1. 点击右上角 ⚙️ 配置按钮，输入阿里云 DashScope API Key
2. 上传音频文件（支持 MP3、WAV、FLAC、M4A、OGG、AAC，最大 7MB）
3. （可选）输入自定义提示词
4. 开启"结构化标签提取"开关
5. 点击"分析音频"

## 配置项

- **API Key**：阿里云 DashScope API Key（必需）
- **模型选择**：qwen3-omni-flash（默认）或 qwen2-omni
- **提示词**：可选的自定义分析提示

## 技术栈

- **后端**：Node.js + Express + Multer
- **前端**：原生 HTML/CSS/JavaScript
- **AI 模型**：Qwen-Omni（音频分析）+ Qwen-Plus（结构化标签抽取）
- **波形图**：WaveSurfer.js

## API

### POST /api/analyze

分析音频文件并返回标签。

**Headers:**
- `x-api-key`: DashScope API Key

**Body (multipart/form-data):**
- `audio`: 音频文件
- `prompt`: 可选的提示词
- `enableTagExtraction`: 是否启用结构化标签提取（"true"/"false"）
- `model`: 模型名称（默认 "qwen3-omini-flash"）

**Response:**
```json
{
  "success": true,
  "audioDescription": "原始音频描述...",
  "structuredTags": "{ JSON 格式标签 }",
  "readableVersion": "可读版 Markdown...",
  "usage": { "total_tokens": 1234 }
}
```

## License

MIT
