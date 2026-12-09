// Render a DBA-reviewable grant script for an explicitly verified schema.
// Never execute SQL here; never default to public or infer from environment.
import {readFile} from 'node:fs/promises';
const schema=process.argv[2];
if(process.argv.length!==3||typeof schema!=='string'||!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)||['public','information_schema','pg_catalog'].includes(schema)||schema.startsWith('pg_'))throw Error('Explicit non-system application schema required');
const source=await readFile(new URL('./coordinator-role.sql',import.meta.url),'utf8');
if(!source.includes('GRANT USAGE ON SCHEMA public TO')||!source.includes('public.whatsapp_sessions'))throw Error('Unexpected role template');
const sql=source.replace('GRANT USAGE ON SCHEMA public TO','GRANT USAGE ON SCHEMA "'+schema+'" TO').replaceAll('public.','"'+schema+'".');
process.stdout.write('-- Generated for explicitly reviewed application schema: '+schema+'\n'+sql);
