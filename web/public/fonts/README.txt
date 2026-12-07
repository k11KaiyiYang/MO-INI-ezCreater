本目录字体仅用于「图标工坊」名称文字渲染的本地开发调试（v2.2.3 起），不随公开仓库分发：
- zpix-9.bdf：Zpix（最像素）中文点阵 9px，© SolidZORO，个人/教育项目免费，商业需向作者购买授权，禁止修改字体文件。
- zpix-8.bdf：Bavaria Regular 英文点阵 8px，© 2005 Michael Schmidt（style-force.net），由 ra2-cameo-gen 项目转换为 BDF。
- 同目录上级的 raiting-sign.png 为精英化角标素材（60×48，来自 ra2-cameo-gen）。

正式运行时不再从 /fonts/ 或 /raiting-sign.png 读取这些文件，而是通过「图标工坊 → 字体与角标素材」面板
在本机导入，由后端 /api/cameo-assets/* 接口提供；素材只保存在本机，不会写入游戏文件，也不会自动下载。

上游资源：https://github.com/iamapig120/ra2-cameo-gen （AGPL-3.0）
  - public/zpix-9.bdf
  - public/zpix-8.bdf
  - public/raiting-sign.png
详细授权说明见程序目录 docs/THIRD-PARTY.md。
注意：公开仓库不提交上述字体与角标文件；请遵守上游项目许可与 Zpix 的商用授权要求。
