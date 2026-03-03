# MP3Tag2-Omni v3

基于阿里云 Qwen-Omni 的音频标签分析工具。上传音频文件，自动提取结构化标签（分类、风格、情绪、乐器、场景等），并反推 AI 音乐生成提示词。

## 功能特性

### 音频分析
- 使用 Qwen-Omni 多模态模型理解音频内容，生成原始描述
- 基于原始描述，由 Qwen-Plus 提取结构化标签（JSON + 可读版）
- 自动生成口语化的优化描述（歌曲/配乐分别使用不同模板）

### 结构化标签
- **一级分类**：歌曲 / 配乐（MECE 互斥穷尽）
- **二级分类**：歌曲 → 音乐风格（流行、摇滚、电子…），配乐 → 使用场景（影视、游戏、广告…）
- **情绪标签**、**乐器标签**、**使用场景**
- **音乐参数**：BPM、拍号、调号、大小调、人声唱法、语言、能量、质感

### 提示词反推
- 中文自然语言提示词 + 英文 style prompt
- v2 版本遵循 Suno 官方 GETI 法则（Genre + Energy + Texture + Intent）

### BPM & 调号检测
- 使用 [Essentia.js](https://essentia.upf.edu/) (WASM) 在浏览器端离线分析
- BPM 检测算法：`PercivalBpmEstimator`
- 调号检测算法：`KeyExtractor`（返回调号 + 大/小调）

### 波形可视化
- 集成 WaveSurfer.js 波形展示
- 高潮/副歌段落检测（基于能量 + 频谱 + 结构分析）
- 检测结果以区域标记在波形上

### 音乐库管理
- 分析结果自动保存到本地 JSON 库
- 支持按一级分类、风格/场景、情绪、乐器、BPM 范围、调号等多维筛选
- 支持删除条目

## 快速开始

### 1. 克隆项目

```bash
git clone https://github.com/milkr/mp3tag2-omini-v3.git
cd mp3tag2-omini-v3
```

### 2. 安装依赖

```bash
npm install
```

### 3. 配置 API Key

创建 `.env` 文件，填入你的阿里云 DashScope API Key：

```bash
echo "DASHSCOPE_API_KEY=你的Key" > .env
```

> API Key 申请地址：[阿里云百炼控制台](https://bailian.console.aliyun.com/?apiKey=1)
>
> 也可以不配置 `.env`，在页面右上角 ⚙️ 中手动输入 API Key（保存在浏览器 localStorage）。

### 4. 启动服务

```bash
npm start
```

访问 http://localhost:3001

## 使用方法

1. 上传音频文件（支持 MP3、WAV、FLAC、M4A、OGG、AAC，最大 7MB）
2. （可选）输入自定义提示词
3. 开启"结构化标签提取"开关
4. 点击"分析音频"
5. 查看分析结果：原始描述、优化描述、结构化标签、BPM/调号
6. 分析结果自动保存到音乐库，可在下方筛选浏览

## 技术栈

| 层级 | 技术 |
|------|------|
| 后端 | Node.js + Express |
| 前端 | 原生 HTML/CSS/JavaScript（单文件） |
| 音频分析 AI | Qwen-Omni（音频理解）+ Qwen-Plus（标签提取 & 描述优化） |
| BPM/调号检测 | [Essentia.js](https://essentia.upf.edu/) v0.1.3（WASM，浏览器端离线） |
| 波形图 | [WaveSurfer.js](https://wavesurfer-js.org/) v6.6.4 |
| 文件上传 | Multer |

## API 接口

### POST /api/analyze

分析音频文件。

- **Headers**: `x-api-key` — DashScope API Key（如服务端已配置 `.env` 则可省略）
- **Body** (multipart/form-data):
  - `audio` — 音频文件
  - `prompt` — 可选，自定义提示词
  - `enableTagExtraction` — `"true"` / `"false"`
  - `model` — 模型名称，默认 `qwen3-omni-flash`

### POST /api/library

保存分析结果到音乐库。

### GET /api/library

查询音乐库，支持 query 参数：`primaryType`、`secondaryTag`、`mood`、`instrument`、`minDuration`、`maxDuration`

### GET /api/library/facets

获取当前库中可用的筛选选项。

### DELETE /api/library/:id

删除指定条目。

## License

MIT
