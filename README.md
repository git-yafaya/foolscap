<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="稿纸图标">

# 稿纸 Foolscap

中文 | [English](README_en.md)

[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="稿纸界面：Markdown 文档与代码块高亮">

</div>

面向 Windows 的简洁文本编辑器，支持语法高亮、Markdown 阅读模式、多标签、草稿保留，以及 UTF-8、UTF-16、GBK 编码。

目前只完成了界面，可在浏览器中预览，还没有 Windows 安装包。后续步骤见 [PLAN.md](PLAN.md)，参与开发请先阅读 [AGENTS.md](AGENTS.md)。

## 运行

需要 Node.js 24。

```sh
git clone https://github.com/git-yafaya/foolscap.git
cd foolscap/frontend
npm install
npm run dev
```

打开终端里显示的网址即可使用。网址末尾加 `?frame` 可查看带窗口按钮的样子。

浏览器预览版的「保存」会下载文件，不会改动原文件。

## 测试与打包

```sh
npm test
npm run build
```

## 许可证

[MIT](LICENSE)
