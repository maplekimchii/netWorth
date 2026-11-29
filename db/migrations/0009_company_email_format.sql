ALTER TYPE "public"."job_kind" ADD VALUE 'email';--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "email_format" text DEFAULT '' NOT NULL;