# NimPulse — راهنمای انتقال، آرشیو و انتشار

این پروژه برای اجرای مستقل و انتشار روی GitHub آماده شده است. کد مسیر ریشه را پویا تشخیص می‌دهد، اما service manager و مسیر plugin در OpenCode باید بعد از جابه‌جایی دوباره نصب شوند.

## انتقال روی همان کامپیوتر

پوشه را منتقل کن و در مسیر جدید اجرا کن:

```sh
cd /path/to/NimPulse
npm install
npm run setup
npm run doctor
```

`setup` هم مسیر سرویس و هم مسیر plugin را در OpenCode به‌روز می‌کند. نیازی نیست سرویس را پیش از انتقال متوقف کنی، اما تا اجرای setup در مسیر جدید، ممکن است راه‌اندازی بعدی به مسیر قبلی اشاره کند.

## انتقال به کامپیوتر دیگر

1. Node.js نسخهٔ ۲۲ یا جدیدتر و OpenCode V2 لازم است.
2. پوشه را کپی کن و `npm install` را اجرا کن.
3. در OpenCode مقصد، credential مربوط به NVIDIA را با `/connect` وصل کن. هیچ API key در پوشه وجود ندارد.
4. اجرا کن:

```sh
npm run setup
npm run doctor
```

تنظیم موجود OpenCode با پشتیبانی JSON/JSONC حفظ می‌شود و پیش از تغییر backup گرفته می‌شود.

## سیستم‌عامل‌ها

- macOS: LaunchAgent
- Linux: systemd user service
- Windows: Scheduled Task
- سایر محیط‌های Node.js: اجرای دستی با `npm start`

بازیابی واقعی `ECONNREFUSED` روی macOS آزمایش شده است. تست‌های تعریف سرویس و integration به‌صورت محلی اجرا می‌شوند؛ پیش از انتشار نسخهٔ tagged، service manager لینوکس و ویندوز را نیز روی سیستم واقعی آزمایش کن. این پروژه به GitHub Actions نیاز ندارد.

## آرشیو و انتشار

فایل‌های اصلی برای انتشار:

- `src/`, `scripts/`, `bin/`, `assets/`, `opencode-plugin/`, `tests/`
- `package.json`, `package-lock.json`, `gateway.config.json`
- `README.md`, `LATENCY.md`, `ENGINEERING_REVIEW.md`, `MIGRATION.md`, `CHANGELOG.md`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `AGENTS.md`, `VERSION`

موارد زیر artifact انتشار نیستند:

- `node_modules/`
- لاگ‌ها و state محلی `runtime/`
- backupهای OpenCode که ممکن است تنظیمات حساس نامرتبط داشته باشند

اگر عمداً می‌خواهی وضعیت یادگرفته‌شده منتقل شود، `runtime/state.json` را جدا و امن منتقل کن؛ برای انتشار عمومی لازم نیست.

## بررسی بسته

```sh
npm ci
npm run check
npm test
npm audit --omit=dev
npm pack --dry-run
```

## حذف کامل

```sh
npm run uninstall
```

این فرمان تنظیمات مربوط به همین gateway و plugin را حذف و سرویس را غیرفعال می‌کند؛ سایر providerها، MCPها و pluginها حفظ می‌شوند.
