// Offline input files only; this generator never opens a provider/application connection.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
const sourceDir=process.argv[2];if(!sourceDir)throw Error('Supply the local Unicode15.1 reference directory');
const hashes={
 'UnicodeData.txt':'2fc713e6a31a87c4850a37fe2caffa4218180fadb5de86b43a143ddb4581fb86',
 'CompositionExclusions.txt':'59d2d9e3dfdf0a999cf9dae11d594f053631222679a2f5710315ea07f7fe82af',
 'NormalizationTest.txt':'871238e37e3be0696ec2bd0891119a041b052da1a84485eda05a5438724b223e',
};
const texts=Object.fromEntries(Object.entries(hashes).map(([name,hash])=>{const b=readFileSync(resolve(sourceDir,name));if(createHash('sha256').update(b).digest('hex')!==hash)throw Error('Unicode source drift: '+name);return[name,b.toString()];}));
const records=new Map();for(const line of texts['UnicodeData.txt'].trim().split('\n')){const f=line.split(';'),parts=f[5].split(' ').filter(Boolean),compat=parts[0]?.startsWith('<')??false;if(compat)parts.shift();records.set(parseInt(f[0],16),{ccc:Number(f[3]),compat,d:parts.map(x=>parseInt(x,16))});}
const excluded=new Set(texts['CompositionExclusions.txt'].split('\n').map(l=>l.split('#')[0].trim()).filter(Boolean).map(x=>parseInt(x,16)));
const ccc=cp=>records.get(cp)?.ccc??0,cache=new Map();
const expand=cp=>{if(cp>=0xac00&&cp<0xac00+11172){const n=cp-0xac00;return[0x1100+Math.floor(n/588),0x1161+Math.floor(n%588/28),...(n%28?[0x11a7+n%28]:[])];}if(cache.has(cp))return cache.get(cp);const r=records.get(cp),value=r?.d.length?r.d.flatMap(expand):[cp];cache.set(cp,value);return value;};
const pairs=[];for(const [cp,r]of records)if(r.d.length===2&&!r.compat&&!excluded.has(cp)&&ccc(r.d[0])===0)pairs.push([...r.d,cp]);
const pairMap=new Map(pairs.map(([a,b,c])=>[a+','+b,c]));
function pair(a,b){if(a>=0x1100&&a<0x1100+19&&b>=0x1161&&b<0x1161+21)return 0xac00+((a-0x1100)*21+b-0x1161)*28;if(a>=0xac00&&a<0xac00+11172&&(a-0xac00)%28===0&&b>=0x11a7&&b<0x11a7+28)return a+b-0x11a7;return pairMap.get(a+','+b);}
function compose(input){const chars=input.flatMap(expand);for(let i=1;i<chars.length;i++){let j=i;while(j>0&&ccc(chars[j])!==0&&ccc(chars[j-1])>ccc(chars[j])){[chars[j-1],chars[j]]=[chars[j],chars[j-1]];j--;}}if(!chars.length)return[];const out=[chars[0]];let starter=0,last=-1;for(const cp of chars.slice(1)){const cls=ccc(cp),next=pair(out[starter],cp);if(last<cls&&next!==undefined)out[starter]=next;else{if(cls===0){starter=out.length;last=-1;}else last=cls;out.push(cp);}}return out;}
const decompositions=[],classes=[],danger=new Set();for(const [cp,r]of records){if(r.d.length)decompositions.push([cp,expand(cp)]);if(r.ccc){classes.push([cp,r.ccc]);danger.add(cp);}if(r.d.length&&String.fromCodePoint(...compose([cp]))!==String.fromCodePoint(cp))danger.add(cp);}
for(const [,second]of pairs)if(ccc(second)===0)danger.add(second);for(let cp=0x1161;cp<0x1161+21;cp++)danger.add(cp);for(let cp=0x11a7;cp<0x11a7+28;cp++)danger.add(cp);
const data={decompositions,classes,pairs,unsafe:[...danger].sort((a,b)=>a-b)},sha256=createHash('sha256').update(JSON.stringify(data)).digest('hex');
const metadata={id:'postgres-17.5-ucd-15.1-'+sha256,unicodeVersion:'15.1.0',postgresVersion:'17.5',sourceHashes:hashes,sha256,hostedSourceAttested:false,license:'Unicode License V3; https://www.unicode.org/license.txt',licenseFile:'scripts/d1-migration/fixtures/UNICODE-LICENSE.txt'};
writeFileSync(new URL('./fixtures/postgres-normalization-profile.json',import.meta.url),JSON.stringify({metadata,...data})+'\n');
writeFileSync(new URL('../../packages/db/src/d1/discovery-text-profile.mjs',import.meta.url),'// Generated from pinned Unicode15.1 / PostgreSQL17.5 data. Unicode License V3.\nexport const DISCOVERY_TEXT_PROFILE='+JSON.stringify(metadata)+';\n');
const cases=[];for(const line of texts['NormalizationTest.txt'].split('\n')){const text=line.split('#')[0].trim();if(!text||text.startsWith('@'))continue;const fields=text.split(';').slice(0,5).map(s=>String.fromCodePoint(...s.trim().split(' ').map(x=>parseInt(x,16))));cases.push([fields,fields[3]]);}
writeFileSync(new URL('./fixtures/unicode-normalization-15.1-cases.json',import.meta.url),JSON.stringify({version:'15.1.0',sourceSha256:hashes['NormalizationTest.txt'],license:metadata.license,cases})+'\n');
console.log(JSON.stringify({profile:metadata.id,decompositions:decompositions.length,classes:classes.length,pairs:pairs.length,cases:cases.length,unsafeScalars:danger.size}));
