# CartWatch 在 Windows 上的首次使用

1. 安装适用于当前用户的 Python 3.10 或以上版本，使用 Chrome 或 Edge。把整个 ZIP 解压到自己的固定目录，例如 `%LOCALAPPDATA%\CartWatch`。请使用本机磁盘。
2. 双击 `Start CartWatch.cmd`。首次运行需要联网，在本目录的 `runtime\venv` 安装时区、商品缩略图和报告进程管理组件。服务只监听本机，窗口保持打开时可执行定时任务，按 Ctrl+C 可停止。
3. 在同一个浏览器登录要采集的平台，确认购物车能打开。在浏览器扩展管理页开启开发者模式，加载已解压的 `runtime\app\extension`。
4. 双击 `Copy Pairing Code.cmd`，把配对码粘贴到插件设置，勾选已登录的平台并点「保存并连接」。也可先连接，登录后从插件点对应平台的「登录后扫描」。定时采集按工作台计划执行。遇到识别问题时，按插件提示核对样本。

价格历史、配对配置、图片缓存和报告保存在 `runtime\data`。升级时先退出服务，保留数据与虚拟环境，替换程序 `runtime\app` 和启动脚本，再从同一路径启动并重新加载原扩展。

工作台默认地址为 `http://127.0.0.1:8766/`。浏览器和服务都运行时才能采集。报告在工作台可读，macOS 系统通知仅在 Mac 可用。Windows 外部 Agent 请配置可执行程序的绝对路径，例如 `python.exe` 加脚本参数。

从源码试用时双击 `scripts\Start CartWatch.cmd`，扩展选择源码中的 `extension`，复制配对码的脚本也在 `scripts` 中。

### Windows 本机自检

在解压目录用 PowerShell 运行以下命令。自检使用独立临时目录和空闲端口。

```powershell
Set-Location .\runtime\app
..\venv\Scripts\python.exe -m unittest discover -s tests -p test_portable_workflow.py
```
