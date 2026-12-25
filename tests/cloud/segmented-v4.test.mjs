/* eslint-env node */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { gunzipSync, gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { verifyCompressedV4 } from '../../cloud-functions/_shared/sync-v4.js'
import { SEGMENT_BYTES, frameV4Member, v4Members } from '../../cloud-functions/_shared/v4-gzip-members.js'

const bundled = await build({
  stdin: { contents: `
    export * from './src/sync/v4-gzip'
    export {workspaceFingerprintV4} from './src/sync/workspace-v4'
    export {verifyDownloadedWorkspaceV4} from './src/sync/v2-verify-remote'
  `, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false,
})
const {compressCloudV4,inflateV4,verifyDownloadedWorkspaceV4,workspaceFingerprintV4} =
  await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'))
const names = ['wordRecords','reviewRecords','chapterRecords','reviewWordStates','achievementEvents','achievementStates']
function make() {
  return {
    backupFormatVersion:'qwerty-backup-v4',
    metadata:{source:{kind:'account',accountId:'fixture'},createdAt:'2026-12-25T00:00:00Z'},
    workspaceData:{
      database:{formatName:'dexie',data:{tables:names.map(name=>({name,schema:'++id'})),data:names.map(tableName=>({tableName,rows:[]}))}},
      settings:{version:1,values:{}},navigation:{currentDict:'cet4',currentChapter:4},
      learnRuntime:{dailySessions:{}},
    },
  }
}
const digest=x=>createHash('sha256').update(x).digest('hex')
test('old gzip stays compatible and bounded, including unframed overflows',async()=>{
  const raw=Buffer.from(JSON.stringify(make()))
  const small=await compressCloudV4(raw)
  assert.equal(v4Members(small).length,1)
  assert.equal(await inflateV4(small),raw.toString())
  const big=gzipSync(Buffer.alloc(32*1024*1024+1,65))
  await assert.rejects(inflateV4(big),/maximum/)
  assert.throws(()=>verifyCompressedV4(big,'fixture','0'.repeat(64)),/maximum/)
  assert.throws(()=>v4Members(new Uint8Array([31,139,8,4,0,0,0,0,0,255,14,0,81,52])),/count/)
})
test('split UTF-8 and full content survive transport, account and canonical checks on both ends',async()=>{
  const s=make()
  const start=Buffer.byteLength(JSON.stringify(s).split('fixture')[0])
  s.metadata.createdAt='大备份'
  const rows=s.workspaceData.database.data.data[0].rows
  rows.push({id:1,word:'boundary'})
  const pad=SEGMENT_BYTES-1-Buffer.byteLength(JSON.stringify(s).split('boundary')[0])
  assert(start>0)
  rows[0].word='x'.repeat(pad)+'词库🧪'+'a'.repeat(3*SEGMENT_BYTES)
  const raw=Buffer.from(JSON.stringify(s))
  assert.equal(raw[SEGMENT_BYTES-1],0xe8)
  const packed=await compressCloudV4(raw)
  const parts=v4Members(packed)
  assert.equal(parts.length,5)
  assert.deepEqual(gunzipSync(packed),raw)
  const hash=await workspaceFingerprintV4(s)
  assert.equal(verifyCompressedV4(packed,'fixture',hash).logicalFingerprint,hash)
  const meta={hasData:true,clientFormatVersion:s.backupFormatVersion,revision:2,logicalFingerprint:hash,
    payloadSha256:digest(packed),sizeBytes:packed.length}
  const remote={...meta,payloadEncoding:'binary',payloadBytes:packed}
  const restored=await verifyDownloadedWorkspaceV4('fixture',meta,remote)
  assert.equal(restored.workspaceData.database.data.data[0].rows[0].word===rows[0].word,true)
  await assert.rejects(verifyDownloadedWorkspaceV4('other',meta,remote),/owner/)
  assert.throws(()=>verifyCompressedV4(packed,'other',hash),/identity/)
  assert.throws(()=>verifyCompressedV4(packed,'fixture','0'.repeat(64)),/fingerprint/)
  for(const bad of [packed.slice(0,-3),Buffer.concat([packed,parts[0].bytes]),Buffer.concat([parts[1].bytes,packed])]){
    assert.throws(()=>v4Members(bad))
    await assert.rejects(inflateV4(bad))
    assert.throws(()=>verifyCompressedV4(bad,'fixture',hash),/gzip/)
  }
  const broken=packed.slice()
  broken[parts[0].bytes.length+33]^=1
  await assert.rejects(inflateV4(broken))
  assert.throws(()=>verifyCompressedV4(broken,'fixture',hash),/gzip/)
  await assert.rejects(verifyDownloadedWorkspaceV4('fixture',meta,{...remote,payloadBytes:broken}),/checksum/)
})
test('segment order, declared lengths and count are bounded before restore',async()=>{
  const data=frameV4Member(gzipSync('hello'),0,1)
  for(const [offset,value] of [[16,2],[17,17],[18,0],[22,2],[data.length-1,12]]){
    const bad=data.slice()
    bad[offset]=value
    assert.throws(()=>v4Members(bad))
  }
  await assert.rejects(compressCloudV4(new Uint8Array(128*1024*1024+1)),/128 MiB/)
})
