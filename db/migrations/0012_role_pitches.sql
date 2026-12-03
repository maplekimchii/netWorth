ALTER TABLE "profile" ADD COLUMN "pitch_banking" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "profile" ADD COLUMN "pitch_investing" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "profile" ADD COLUMN "pitch_markets" text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE "profile" SET "pitch_banking" = "pitch_generic" WHERE "pitch_banking" = '';
