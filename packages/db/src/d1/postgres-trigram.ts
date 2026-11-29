import {POSTGRES_LOWER_PAIRS,POSTGRES_WORD_RANGES} from './postgres-text-profile';
import {createPostgresTrigramMatcher} from './postgres-trigram-core.mjs';
export {POSTGRES_TEXT_PROFILE} from './postgres-text-profile';
/** Runtime and offline transfer share one PostgreSQL-compatible tokenizer. */
export const {assertPostgresMatchText,postgresIsAlnum,postgresLower,postgresTrigrams,postgresTrigramSimilarity,postgresSimilarity,postgresIlikeGlob}=createPostgresTrigramMatcher(POSTGRES_LOWER_PAIRS,POSTGRES_WORD_RANGES);
