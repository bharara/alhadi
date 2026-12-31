import { z } from "zod";
import { WEBSITE_PROJECT_SLUGS } from "../inventory/fields";
import { optionalText, requiredText } from "../validation";

/** What people and AI apps write in an article. */
export const articleFields = {
  title: requiredText(200),
  body_html: z.string().max(300_000, "The article is too long"),
  excerpt: optionalText(400),
  cover_alt: optionalText(200),
  tags: z.array(z.string().trim().min(1).max(40)).max(10),
  project_slug: z.enum(WEBSITE_PROJECT_SLUGS).nullable(),
  seo_title: optionalText(120),
  seo_description: optionalText(320),
  author_name: optionalText(120),
};
