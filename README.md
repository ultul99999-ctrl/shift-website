# 工廠排班

作者：坎離

工廠排班網站：公司註冊申請、總管理開通、員工管理、班別管理（早中晚自訂顏色工時）、整月班表點格子排班、加班紀錄（1.34／1.67／2 倍估加班費）、每月統計、忘記密碼重設。

- Node 內建 http、無外部套件
- 有 `DATABASE_URL`（Neon Postgres）存雲端資料表 `shift_state`，重新部署不清空；沒有就存本機 `data.json`（僅測試）
- 總管理後台 `/admin`，密碼只認環境變數 `ADMIN_PASSWORD`
- 環境變數：`DATABASE_URL`、`ADMIN_PASSWORD`、`RESEND_API_KEY`、`NOTIFY_TO_EMAIL`、`MAINTENANCE_KEY`、`SITE_URL`
- 維修模式：後台按鈕，或 POST `/api/admin/maintenance` 帶 `x-maintenance-key` 標頭，15 分鐘自動關閉
- 客人頁面無銷售文案、無售價、無管理員入口
