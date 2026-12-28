<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="Foolscap icon">

# Foolscap

[中文](README.md) | English

[![License](https://img.shields.io/github/license/git-yafaya/foolscap)](LICENSE)

<img src="docs/screenshot.jpg" width="760" alt="Foolscap showing a Markdown document with a highlighted code block">

</div>

A quiet text editor for Windows with syntax highlighting, a Markdown reading view, tabs, draft recovery, and support for UTF-8, UTF-16 and GBK.

Only the interface is finished so far. It runs in a browser; there is no Windows installer yet, and the interface is in Chinese. See [PLAN.md](PLAN.md) for the next steps and [AGENTS.md](AGENTS.md) before contributing (both in Chinese).

## Run

Requires Node.js 24.

```sh
git clone https://github.com/git-yafaya/foolscap.git
cd foolscap/frontend
npm install
npm run dev
```

Open the address shown in the terminal. Add `?frame` to the address to see the window buttons.

In the browser preview, saving downloads a file and leaves the original untouched.

## Test and build

```sh
npm test
npm run build
```

## License

[MIT](LICENSE)
