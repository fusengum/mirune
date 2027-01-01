-- BS・CSのアンテナへの給電（チューナーごと。docs/design/isdb-scanner.md）。既定は今までどおり送らない
ALTER TABLE "tuners" ADD COLUMN "lnb_power" boolean DEFAULT false NOT NULL;