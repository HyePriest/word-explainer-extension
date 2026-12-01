# 在 SumatraPDF 中划词解释

在 [SumatraPDF](https://www.sumatrapdfreader.org/) 里选中单词或句子，按快捷键或点右键菜单，就会在选区旁边弹出一个小窗口，显示和网页划词相同的中文释义或英英释义，也可以直接加入生词本。

SumatraPDF 本身不需要修改，用的是它自带的 `SelectionHandlers` 高级设置。查词窗口是 Chrome 的一个独立小窗口，里面运行的就是本插件，所以 API Key、主题和生词本都与浏览器里的完全一致。

## 安装

1. 按 [Windows PDF 使用说明](README-Windows-PDF.md) 安装（或重新安装）启动器：双击 `Install-WordExplainer.cmd`。已经装过旧版的也要重新运行一次，才会注册查词功能。
2. 安装结束时会用记事本打开 `SumatraPDF-SelectionHandlers.txt`（位于 `%LOCALAPPDATA%\WordExplainerLauncher`），里面已经填好了本机路径。
3. 在 SumatraPDF 中打开 **设置 → 高级设置…**（或按 `Ctrl+K` 输入 `open settings`），打开 `SumatraPDF-settings.txt`。
4. 找到 `SelectionHandlers [` 开头的一段，按 SumatraPDF 版本，用记事本里的 **A 段（3.7 及以上）** 或 **B 段（3.6）** 替换它。只保留一段；如果原来已经有自己的条目，就只把两个 `[ ... ]` 条目复制进去。
5. 保存设置文件，重启 SumatraPDF。

不确定版本时，在 SumatraPDF 的 **帮助 → 关于** 中查看。

## 使用

选中文字后：

| 操作 | 结果 |
| --- | --- |
| `Alt+Q`，或右键 → 划词解释：中文释义 | 中文释义 / 翻译 |
| `Alt+W`，或右键 → 划词解释：英英释义 | 英英释义 |
| 3.7 起：选区浮动工具栏上的 **中** / **EN** 按钮 | 同上 |

- 一次只保留一个查词窗口，新的查询会替换上一个。
- 窗口可以拖动、调整大小，调整后的大小会记住，下次沿用。
- 按 `Esc` 或点 × 关闭窗口；点窗口外面回到 SumatraPDF 继续读，窗口不会自动关闭。
- 在解释结果里再选中文字，可以继续查词，结果在同一个窗口里替换。
- 快捷键可在设置文件中改成别的组合，写法如 `Key = Ctrl + Alt + E`。

## 3.6 与 3.7 的区别

| | 3.7 及以上（A 段，`Exe`） | 3.6（B 段，`URL`） |
| --- | --- | --- |
| 调用方式 | 直接运行启动器，选中文字通过临时文件传递 | 打开 `wordexplainer://` 链接，由 Windows 交给启动器 |
| 长文本 | 不受网址长度限制（插件一次最多解释 20,000 字符） | 较长的选区会被 SumatraPDF 截断（3.6 约 1 KB） |
| 窗口位置 | 紧贴选区 | 放在鼠标指针附近 |
| 生词本来源 | 记录 PDF 文件名和页码 | 只记录“SumatraPDF” |
| 浮动工具栏按钮 | 有 | 无 |

两种方式都只能拿到选中的文字本身，拿不到所在的整句，所以生词本里该词的“上下文”就是你选中的内容。需要保存例句时，可以选中整句后用“中文释义”翻译，再在结果里选中单词收藏。

## 工作原理

```text
SumatraPDF ──(选中文字)──▶ WordExplainerLauncher.exe ──▶ chrome.exe --app=chrome-extension://<插件ID>/lookup/lookup.html?...
                                                              │
                                                              └─ 插件页面调用 DeepSeek，显示解释，读写生词本
```

- 启动器只在本机传递文字，不联网；文字只在插件请求解释时发送给 DeepSeek，与网页划词相同。
- 启动器使用安装时选择的 Chrome 个人资料和插件 ID（`config.json`）。插件 ID 变了要重新运行安装脚本。

## 故障排查

- **右键菜单里没有“划词解释”**：设置文件没保存成功，或 `SelectionHandlers` 写在了别的段落里面。确认它在文件最外层，修改后重启 SumatraPDF。
- **3.6 点了没反应**：启动器没有注册 `wordexplainer:` 协议。重新运行 `Install-WordExplainer.cmd`。
- **3.7 提示 “External viewer executable not found”**：`Exe` 中的路径不对，重新复制记事本里的 A 段。
- **弹出了普通的 Chrome 标签页，或提示无法打开页面**：插件 ID 或个人资料不对，或插件被停用。重新运行安装脚本。
- **窗口位置偏移**：多显示器且缩放比例不同时，可能出现偏移，可以手动拖动。
- 其他错误记录在 `%LOCALAPPDATA%\WordExplainerLauncher\launcher.log`。

## 卸载

运行 `Uninstall-WordExplainer.cmd` 会同时删除 `wordexplainer:` 协议注册。SumatraPDF 设置文件中的 `SelectionHandlers` 条目需要手动删除。
