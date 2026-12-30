import type { Platform } from "../rules";
import { facebook } from "./facebook";
import { instagram } from "./instagram";
import type { Network } from "./network";

export const networks: Record<Platform, Network> = { facebook, instagram };
