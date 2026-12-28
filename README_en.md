<div align="center">

<img src="frontend/public/icon.svg" width="96" alt="Foolscap icon">

# Foolscap

[中文](README.md) | English

</div>

A quiet text editor for Windows with syntax highlighting, a Markdown reading view, tabs, draft recovery, and support for UTF-8, UTF-16 and GBK.

Only the interface is finished so far. It runs in a browser; there is no Windows installer yet, and the interface is in Chinese. See [PLAN.md](PLAN.md) (Chinese) for the next steps.

## Run

Requires Node.js 24.

```sh
cd frontend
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
