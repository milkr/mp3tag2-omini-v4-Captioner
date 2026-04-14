# SESSION

最后更新时间：`2026-04-14 18:08:40 CST`

## 项目定位

- 仓库目录：`mp3tag2-omini-v4-Captioner`
- 当前端口：`42617`
- 当前模式：`Captioner only`
- 当前主入口动作：`理解音频并生成标签`
- 页面大标题：`mp32tag_Captioner`

## 当前进度

- 已完成 `0410 -> 0412 -> mp3tag2-omini-v4-Captioner` 的独立增量副本演进
- 已移除运行链路中的 `Flash / compare` 分支，当前只保留 `Captioner`
- 已把第一步收敛成一次产出：
  - `原始文字 A`
  - `ASR 歌词 / 转写`
  - `标签C`
- `歌词结构`、`风格提示 结构版（GETI）`、`风格提示 描述版` 仍按需生成
- 已修复前端因旧 compare 代码残留导致的按钮不可点击问题
- 已把页面主标题改为 `mp32tag_Captioner`
- 已把 `TagC` 常见英文标签做中文化归一
- 已把 `场景关系` 独立阈值降到 `0.80`
- 其余 `TagC` 字段当前阈值为 `0.90`
- 已完成 `TagC` 一级分类稳定化的第三版调整：
  - 先独立判 `歌曲 / 配乐`
  - 再把判定结果强制写回 `TagC`
  - 当前 `TagC` 一级分类只看 `Captioner 原始描述`
  - `ASR` 不再参与 `TagC` 一级分类
  - `ASR` 也不再阻塞 `TagC` 首屏产出
- 当前 `TagC` 缓存版本：`2026-04-14-primary-type-v3`

## 当前本地状态

- `data/library.json` 当前有 `7` 条记录
- `logs/task-cache/` 当前有 `36` 个缓存文件
- 当前服务可在 `http://127.0.0.1:42617/` 打开
- 当前本地环境下 `/api/check-key` 返回 `{"hasKey":true}`

## 改动文件

- [server.js](/Users/chenlei01/Documents/my-codex/mp3tag2-omini-v4-Captioner/server.js)
  - 切到 `Captioner only`
  - `understand` 动作改为同时生成 `标签C`
  - `TagC` 通用阈值改为 `0.90`
  - `场景关系` 独立阈值改为 `0.80`
  - 新增并迭代 `一级分类稳定化` 决策链路
  - `TagC` 缓存加入版本判断，旧输出会自动重生
  - 最新版本中，`TagC` 只基于 `Captioner 原始描述`
- [public/index.html](/Users/chenlei01/Documents/my-codex/mp3tag2-omini-v4-Captioner/public/index.html)
  - 清掉 compare 相关运行逻辑
  - 修复上传后按钮不可点问题
  - 按钮文案改为 `理解音频并生成标签`
  - 页面主标题改为 `mp32tag_Captioner`
  - 前端显示逻辑同步 `场景关系 0.80 / 其余标签 0.90`
  - 成本面板支持把“随理解一起生成的标签C”记到标签 tab
  - 落库时会带上 `primaryTypeDecision / tagPipelineVersion`
- [README.md](/Users/chenlei01/Documents/my-codex/mp3tag2-omini-v4-Captioner/README.md)
  - 已按当前目录、当前链路和开箱步骤重写
- [SESSION.md](/Users/chenlei01/Documents/my-codex/mp3tag2-omini-v4-Captioner/SESSION.md)
  - 当前交接状态、改动文件和下一步

## 已验证项

- `node --check server.js`
- 抽取 `public/index.html` 内联脚本后执行 `node --check`
- `npm run check`
- `curl -I http://127.0.0.1:42617/`
- `curl -s http://127.0.0.1:42617/api/check-key`
- 目录已重命名为 `mp3tag2-omini-v4-Captioner`
- 当前服务已从新目录启动并可访问

## 当前已知问题

- `场景关系` 下方的说明文字目前还是直接显示 `三级分类.父级关系说明`
- 这段说明不会跟着阈值过滤一起收缩，所以可能提到已经被刷掉的候选关系
- 每次点击动作时，前端仍会重新上传音频
- `歌词结构` 仍是最慢的一步
- 长音频和大文件仍受 `7MB` 与模型时长限制影响
- 边界型器乐在 `歌曲 / 配乐` 之间仍可能存在模型波动

## 下一步

1. 收敛 `场景关系` 的说明文字，只解释当前保留下来的关系，不再混入被过滤候选
2. 评估是否要把 `primaryTypeDecision.reason` 暴露到 UI，方便解释“为什么判成歌曲/配乐”
3. 评估是否要给 `场景关系` 增加“当前没有额外索引场景”提示
4. 评估 `sessionId` 或服务端文件复用，减少重复上传
