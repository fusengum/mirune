ALTER TABLE "reservations" ADD COLUMN "continues_id" bigint;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_continues_id_reservations_id_fk" FOREIGN KEY ("continues_id") REFERENCES "public"."reservations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reservations_continues_id_idx" ON "reservations" USING btree ("continues_id");