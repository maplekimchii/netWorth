CREATE TYPE "public"."message_channel" AS ENUM('email', 'linkedin');--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "channel" "message_channel" DEFAULT 'email' NOT NULL;