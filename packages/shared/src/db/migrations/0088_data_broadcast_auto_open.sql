-- データ放送を自動で表示するか（人ごと、既定オフ）
ALTER TABLE "users" ADD COLUMN "auto_open_data_broadcast" boolean DEFAULT false NOT NULL;
