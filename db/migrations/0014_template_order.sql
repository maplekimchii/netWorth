ALTER TABLE "email_templates" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_templates" ADD COLUMN "use" text DEFAULT '' NOT NULL;--> statement-breakpoint
-- The number at the start of a name ("9. Nudge") used to mean two things. Split it: "use" keeps what auto-pick did with it,
-- "position" keeps the order the list had (type of email, then number, then name), and the name loses the number.
UPDATE "email_templates" SET "use" = CASE substring("name" from '^[0-9]+')
  WHEN '1' THEN 'cold' WHEN '2' THEN 'waterloo' WHEN '3' THEN 'shared'
  WHEN '9' THEN 'nudge' WHEN '10' THEN 'nudge_later' WHEN '11' THEN 'keep_in_touch' ELSE '' END;--> statement-breakpoint
UPDATE "email_templates" t SET "position" = r.n FROM (
  SELECT "id", row_number() OVER (ORDER BY "kind", nullif(substring("name" from '^[0-9]+'), '')::int NULLS LAST, "name") AS n FROM "email_templates"
) r WHERE r."id" = t."id";--> statement-breakpoint
UPDATE "email_templates" SET "name" = regexp_replace("name", '^[0-9]+[.):]?\s*', '') WHERE regexp_replace("name", '^[0-9]+[.):]?\s*', '') <> '';
