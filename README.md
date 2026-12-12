关于PTA不能直接复制粘贴的问题
# PTA 刷题助手（Edge / Chrome 扩展）

在 PTA（拼题A，pintia.cn）页面上，把代码**逐字写入**代码编辑器，绕过"禁止粘贴"，并支持单选题扫描点选、可选 DeepSeek 辅助作答。

---

## 一、安装（1 分钟）

1. 打开 Edge，地址栏输入 `edge://extensions/` 回车
2. 左下角打开 **开发人员模式**
3. 点 **加载解压缩的扩展** → 选择本文件夹：`pta-helper`
4. 装好后回到 PTA 页面，**刷新一次（F5）**
5. 按 `Ctrl + Shift + Y`，或点工具栏的扩展图标，弹出面板

> Chrome 同理，地址换成 `chrome://extensions/`。

---

## 二、用法

### 1. 编程题：把代码"敲"进去

1. 打开代码题页面，**先用鼠标点一下代码编辑区**（让工具认出是哪一块）
2. 面板 → 「代码」页 → 把代码粘贴进面板里的输入框（这个框能正常粘贴，也可以点「读剪贴板」）
3. 选模式：
   - **拟人逐字输入**（默认）：间隔 20ms、每次 1 字，300 字符约 7 秒
   - **瞬间写入**：一次性写入，最快
4. 点「敲进编辑器」→ 进度条走完 → 自己点页面上的「保存 / 提交本题作答」

### 2. 选择题：扫描 + 点选

- 「选择题」页 → 「扫描本页选择题」→ 每题显示题干摘要 + A/B/C/D 按钮
- **点字母 = 直接在页面上选中该选项**（绿色高亮为已选中）
- 有 Key 时点「AI 全部作答」，紫色描边表示 AI 建议，仍需自己复核

### 3. 设置（可选）

「设置」页填 DeepSeek API Key（`platform.deepseek.com` → API keys）→ 保存 → 测试连通。

不填 Key 完全不影响核心功能：代码输入、选择题点选都是纯前端实现。

---

## 三、为什么能绕过"禁止粘贴"

页面阻止粘贴靠的是拦截 `paste` 事件（`e.preventDefault()`）。本扩展**完全不触发 paste 事件**：

| 编辑器 | 注入方式 |
|---|---|
| CodeMirror 5 | `cm.replaceRange()` 逐段调用 + `setCursor()` |
| CodeMirror 6 | `view.dispatch({changes})` 逐段提交 |
| Monaco | `ed.executeEdits()` |
| Ace | `ed.insert()` |
| 原生 textarea | `document.execCommand('insertText')`（产生真实 input 事件，React 可控） |

编辑器只看到"内容变了"，和手动敲键的效果一致；输入过程中光标会真实移动、会自动滚动跟随。

---

## 四、已知限制

1. **编辑器识别失败**：刷新页面后重试，或先点一下代码区再打开面板。面板底部会显示当前识别到的编辑器类型（绿色=已连接）。
2. **快捷键被页面占用**：`Ctrl+Shift+Y` 是纯页面内监听，若无效请点扩展图标。
3. **题面识别**：选择题按"包含 ≥2 个单选框的最近容器"聚类，PTA 改版后可能需要微调 `Choice.scan()`。
4. **AI 作答的代码**：PTA 测试点较严，AI 生成的 C 代码**无法保证通过**，务必自己跑样例；提交前请自行审阅。
5. **AI 请求走后台**：如需换自建/中转地址，要在 `manifest.json` 的 `host_permissions` 里加上对应域名，否则后台会被跨域拦。
6. **不自动提交**：工具只负责输入/点选，保存与提交由你点，避免误提交。


---

## 五、文件说明

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 清单（权限、注入范围、快捷键） |
| `content.js` | 编辑器适配层 + 选择题逻辑 + Shadow DOM 面板 UI |
| `background.js` | 图标点击/快捷键转发 + DeepSeek 请求代理 |
| `README.md` | 本文件 |

---

## 六、调试

在 PTA 页面按 `F12` → Console：

- 加载成功会打印 `[PTA 刷题助手] 已加载…`
- 报错会以 `[刷题助手]` 开头
- 想确认注入方式：Console 里执行 `document.querySelector('.CodeMirror')` / `document.querySelector('.cm-editor')` / `document.querySelector('.monaco-editor')`，看哪个非空
