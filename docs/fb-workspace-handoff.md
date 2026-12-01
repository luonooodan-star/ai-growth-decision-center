# FB 工作台个人账号跳转（公司 Mac）

入口：决策中心的 HTTPS 地址 → 授权与连接 → 使用本人授权进入 FB 投放工作台。
仅已登录的投放账号（operator）可用，包括 growth；每个账号只使用本人绑定的 Meta。designer 或 Basic 脚本登录不能进入。
首次在旧设备通过同页的「Meta 授权 / 撤销」绑定自己的 FB。
绑定有效时，新设备登录同一中心账号即可进入。绑定最多七天，Meta 自身过期也需重新授权。
新会话不迁移浏览器本地队列；不能靠新设备接管旧设备正在上传的文件。

上线前要有同一主机名、不同端口的受信任 HTTPS 入口（中心使用配置中的安全入口，而非 HTTP 8081）。
中心的 8081 监听用于公司 Mac 本机的会话检查，不需要新增公网端口。
两端改动均随决策中心仓库交付：上传端通过现有安装器更新 Vite 插件，**不改工作台页面**。
等现有上传结束，再在已经更新源码的公司 Mac 执行：

```sh
cd /Users/toufanga/Services/ai-growth-decision-center &&
npm run build:company &&
node scripts/company-mac/setup-meta-local-bridge.mjs /Users/toufanga/Downloads/work/meta-asset-uploader &&
launchctl kickstart -k "gui/$(id -u)/com.meta-creative-vault" &&
launchctl kickstart -k "gui/$(id -u)/com.luonooodan.ai-growth-decision-center"
```

如不是默认上传地址，安装命令最后追加原有 workspace HTTPS origin。
重启决策中心后需重新登录中心，不用因此重新绑定 FB。
验收：第二台设备确认 FB 显示本人的名字；中心退出后再次请求账户数据应失败；
另一员工登录不能使用前一人的绑定。若浏览器已有不同的直接 FB 会话，使用独立浏览器配置，不要中断正在上传的任务。
直接访问旧网址仍保留原来的 FB 登录方式。撤销个人桥接不会撤回已发送的广告任务。
