# mp3tag2-omini-v4-Captioner

本项目是一个本地运行的音频理解工具，当前只保留 `Captioner` 主链路。它的目标是把一段音频拆成可复用的理解结果，方便做检索、归档、标签观察和后续生成实验。

## 当前状态

- 仓库目录：`mp3tag2-omini-v4-Captioner`
- GitHub 仓库：`https://github.com/milkr/mp3tag2-omini-v4-Captioner`
- 默认端口：`42617`
- 浏览器页签标题：`mp3totags_v3`
- 页面大标题：`mp32tag_Captioner`
- 分析模式：`Captioner only`
- 主入口按钮：`理解音频并生成标签`

## 当前主链路

点击 `理解音频并生成标签` 后：

1. 先跑 `Captioner`
2. 先基于 `Captioner 原始描述` 快速生成一版 `标签C`
3. 同步返回 `ASR 歌词 / 转写`
4. 如果 `ASR` 识别出稳定歌词，会把 `标签C` 一级分类纠偏为 `歌曲`，并刷新最终 `标签C`
5. 再按需生成：
   - `歌词结构`
   - `歌词结构 -> 生成理解内容`
   - `风格提示 结构版（GETI）`
   - `风格提示 描述版`

当前重点变化：

- `TagC` 首屏仍优先基于 `Captioner 原始描述` 快速返回
- 如果 `ASR` 返回稳定歌词，`TagC` 一级分类会被纠偏为 `歌曲`
- `ASR` 不阻塞 `TagC` 首屏产出，但会参与最终一级分类纠偏
- `ASR` 继续用于转写和歌词结构链路

## TagC 规则摘要

- 一级分类固定：`歌曲` 或 `配乐`
- 若一级分类 = `歌曲`
  - 二级分类维度固定为 `风格`
- 若一级分类 = `配乐`
  - 二级分类维度固定为 `使用场景`
  - 可继续输出三级分类和 `场景关系`
- 常见英文风格 / 情绪 / 乐器会优先转中文

当前阈值：

- `TagC` 通用保留阈值：`0.90`
- `场景关系` 独立保留 / 展示阈值：`0.80`

说明：

- `场景关系` 只在 `一级分类 = 配乐` 时渲染
- 主场景和 `索引保留项` 目前都使用同一个 `0.80` 阈值
- `TagC` 当前缓存版本会自动淘汰旧版不兼容结果

## 开箱即用

### 环境要求

- Node.js `>= 18`
- 一个可用的 DashScope API Key

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

```bash
cp .env.example .env
```

最小配置：

```bash
DASHSCOPE_API_KEY=你的真实 Key
PORT=42617
ANALYZE_ASR_MODE=sync
```

说明：

- 仓库不包含真实 key
  - `.env` 已被 `.gitignore` 忽略，不会进入版本库
- `PORT=42617`
  - 当前项目固定使用这个端口，避免和常见本地服务冲突
- `ANALYZE_ASR_MODE=sync`
  - 当前默认推荐值
- `PUBLIC_BASE_URL`
  - 只有外部服务需要访问临时音频 URL 时才需要

### 3. 启动服务

```bash
npm start
```

打开：

```text
http://127.0.0.1:42617
```

### 4. 最小自检

```bash
npm run check
curl -I http://127.0.0.1:42617
curl -s http://127.0.0.1:42617/api/check-key
```

至少确认：

1. 首页能打开
2. `/api/check-key` 返回 `{"hasKey":true}`，或者你准备在本地补好服务端 Key
3. 上传音频后能点击 `理解音频并生成标签`
4. 第一步能看到 `原始文字 A / ASR / 标签C`
5. 后续按钮 `歌词结构 / 风格提示` 能正常解锁

## 使用方式

### 默认流程

1. 上传音频
2. 点击 `理解音频并生成标签`
3. 查看：
   - `原始文字 A`
   - `ASR 歌词 / 转写`
   - `标签C`
4. 再按需点击：
   - `歌词结构`
   - `风格提示 结构版（GETI）`
   - `风格提示 描述版`
5. 如需歌词深度理解，再在歌词结构区域点击 `生成理解内容`

### 当前本地数据

项目里有两层本地数据：

- 结果库：`data/library.json`
- 任务缓存：`logs/task-cache/`

作用区别：

- 结果库存放最终历史记录
- 任务缓存复用相同音频 + 相同 prompt 的中间结果

如果要清空本地历史、缓存和上传临时文件：

```bash
npm run reset-local-state
```

它会清掉：

- `data/library.json`
- `logs/task-cache/`
- `logs/analysis-results/`
- `logs/requests/`
- `uploads/`

## 目录说明

- `server.js`
  - 后端入口
- `public/index.html`
  - 主页面
- `.env.example`
  - 最小环境变量模板
- `SESSION.md`
  - 当前交接状态
- `data/library.json`
  - 本地结果库
- `logs/task-cache/`
  - 任务缓存
- `logs/analysis-results/`
  - 请求结果快照
- `scripts/reset_local_state.sh`
  - 清空本地历史和缓存
- `scripts/run_cloudflare_tunnel.sh`
  - 可选的 Cloudflare Tunnel 脚本，默认转发 `42617`
- `backups/`
  - 本地快照目录

## 当前已知限制

- 上传大小当前限制为 `7MB`
- 长音频仍可能失败，不等于“无限支持”
- 每次点击动作时，前端仍会重新上传音频，还没做 `sessionId` / 文件复用
- `歌词结构` 明显慢于其它动作
- 纯音乐、弱人声或发音不清时，ASR 可能为空
- `场景关系` 下方说明文字目前仍可能提到已被阈值刷掉的候选关系
- 边界型器乐在 `歌曲 / 配乐` 间仍可能有模型波动
- `/api/rate` 仍未实现
- 项目当前仍以本地联调为主，没有系统化自动测试

## 一句话接手版

如果只是第一次接手，按下面做就够了：

1. `npm install`
2. `cp .env.example .env`
3. 在 `.env` 填 `DASHSCOPE_API_KEY`
4. `npm start`
5. 打开 `http://127.0.0.1:42617`
6. 上传音频后先点 `理解音频并生成标签`
