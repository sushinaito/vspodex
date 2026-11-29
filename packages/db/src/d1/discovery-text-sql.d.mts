export interface DiscoveryTextStage {prefix?:string;mode?:'all'|'mentions'|'excerpt'}
export function postgresNfkcSql(value:string):string;
export function postgresNfkcLowerSql(value:string):string;
export function postgresPartyNameCtes(sources:string,options?:{prefix?:string}):string;
export function postgresDiscoveryTextCtes(sources:string,options?:DiscoveryTextStage):string;
export function postgresDiscoveryTextQuery(sources:string,options?:DiscoveryTextStage):string;
