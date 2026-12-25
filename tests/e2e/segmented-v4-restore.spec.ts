import { expect, test } from '@playwright/test'

test('typing cursor respects one-sided changes and both sides keep learning evidence', async ({ page }) => {
  await page.goto('/tests/e2e/backup-harness.html')
  await expect.poll(() => page.evaluate(() => Boolean((window as any).__backupHarness))).toBe(true)
  const result = await page.evaluate(async () => {
    const h = (window as any).__backupHarness
    const owner = { kind: 'account', accountId: 'navigation-lab' }
    await h.seed()
    const baseline = await h.captureWorkingWorkspaceV4(owner)
    const shared = { currentDict: 'cet4', currentChapter: 0 }
    const a = structuredClone(baseline)
    const b = structuredClone(baseline)
    const learn = async (s: any, chapter: number, tag: number) => {
      s.workspaceData.navigation = { ...shared, currentChapter: chapter }
      s.workspaceData.learnRuntime.dailySessions.cet4 = {
        version: 1, sessionId: 'shared-session', dict: 'cet4', dateKey: '2026-12-25',
        startedAt: 1800000000, status: 'active', dailyNewTarget: 0, plannedNewWords: 0,
        plannedReviewWords: ['cancel'], carryOverAcquisitionWords: [],
        completedBlockIds: ['common', 'block-' + tag], blockCount: 2, accumulatedActiveSeconds: 30,
      }
      const records = s.workspaceData.database.data.data.find((t: any) => t.tableName === 'wordRecords')
      records.rows.push({ ...records.rows[0], id: 9999, dict: 'cet4', word: 'cancel', chapter: -1,
        sourceMode: 'learn', learnItemKind: 'review', attemptId: 'cccccccc-0000-4000-8000-' + String(tag).padStart(12,'0'),
        timeStamp: 1800000000 + tag, reviewRatingDecision: { eligible: true, rating: 'good', confidence: 1, reasonCodes: [] } })
      s.workspaceData.database.data.tables.find((t: any) => t.name === 'wordRecords').rowCount = records.rows.length
    }
    await learn(a, 4, 1)
    await learn(b, 6, 2)
    const merge = h.mergeAccountV4Snapshots
    const ab = await merge(a,b,shared)
    const ba = await merge(b,a,shared)
    const retry = await merge(ab,b,shared)
    const pos = (s: any) => s.workspaceData.navigation.currentChapter
    const restored = async (s: any) => {
      await h.restoreWorkingWorkspaceV4(s, owner)
      const matches = (await h.db.wordRecords.toArray()).filter((x: any) => x.attemptId?.startsWith('cccccccc-'))
      const state = await h.db.reviewWordStates.where('[dict+word]').equals(['cet4','cancel']).first()
      return [matches.length, state.reviewCount, state.nextReviewAt]
    }
    const one = await restored(ab)
    const two = await restored(ba)
    const last = await restored(retry)
    const cloud = await merge(a,b,a.workspaceData.navigation)
    const old = await merge(a,b)
    return {blocks:retry.workspaceData.learnRuntime.dailySessions.cet4.completedBlockIds,positions:[pos(ab),pos(ba),pos(retry),pos(cloud),pos(old)],one,two,last}
  })
  expect(result.blocks).toEqual(['block-1','block-2','common'])
  expect(result.positions).toEqual([4,6,4,6,4])
  expect(result.one.slice(0,2)).toEqual([2,2])
  expect(result.two).toEqual(result.one)
  expect(result.last).toEqual(result.one)
})

test('large V4 reopens with all six tables and rolls back the last failing batch',async({page})=>{
  test.setTimeout(300000)
  await page.goto('/tests/e2e/backup-harness.html')
  await expect.poll(() => page.evaluate(() => Boolean((window as any).__backupHarness))).toBe(true)
  const result=await page.evaluate(async()=>{
    const h=(window as any).__backupHarness
    const { payloadV4,verifyDownloadedWorkspaceV4,restoreDexieTables }=h
    const owner={kind:'account',accountId:'s2-segments'}
    await h.seed()
    const original=await h.captureWorkingWorkspaceV4(owner)
    const data=original.workspaceData.database.data
    const attempts=data.data.find((t:any)=>t.tableName==='wordRecords')
    const sample=attempts.rows[0]
    if(!sample)throw Error('empty fixture')
    attempts.rows=Array.from({length:42000},(_,i)=>({...sample,id:i+1,word:'分段恢复🌐'+i,details:'测'.repeat(478)}))
    data.tables.find((t:any)=>t.name==='wordRecords').rowCount=42000
    const expected=await h.workspaceFingerprintV4(original)
    const {bytes,checksum}=await payloadV4(original)
    const pin={hasData:true,revision:11,clientFormatVersion:'qwerty-backup-v4',logicalFingerprint:expected,sizeBytes:bytes.length,payloadSha256:checksum}
    const verified=await verifyDownloadedWorkspaceV4(owner.accountId,pin,{...pin,payloadEncoding:'binary',payloadBytes:bytes})
    await h.db.transaction('rw',h.db.tables,async()=>{ for (const t of h.db.tables)await t.clear() })
    await h.restoreWorkingWorkspaceV4(verified,owner)
    const readback=await h.captureWorkingWorkspaceV4(owner)
    const after=await h.workspaceFingerprintV4(readback)
    const initial=await h.db.wordRecords.count()
    const candidate=structuredClone(data)
    const target=candidate.data.find((t:any)=>t.tableName==='wordRecords')
    target.rows=target.rows.slice(0,1001)
    target.rows[1000].id=target.rows[0].id
    candidate.tables.find((t:any)=>t.name==='wordRecords').rowCount=1001
    let error=''
    try{await restoreDexieTables(h.db,{...original.workspaceData.database,data:candidate})}
    catch(e){error=String(e).slice(0,160)}
    const unchanged=await h.workspaceFingerprintV4(await h.captureWorkingWorkspaceV4(owner))
    target.rows[1000].id=1001
    const table=h.db.wordRecords
    let calls=0
    const interrupt=()=>{
      if(++calls===1001)throw Error('Injected late write error')
    }
    table.hook('creating',interrupt)
    let interrupted=false
    try{await restoreDexieTables(h.db,{...original.workspaceData.database,data:candidate})}
    catch(e){interrupted=String(e).includes('Injected late write error')}
    finally{table.hook("creating").unsubscribe(interrupt)}
    if(!interrupted||calls!==1001)throw Error('late write injection missed')
    if(unchanged!==expected)throw Error('failed staging mutated data')
    const rollback=await h.workspaceFingerprintV4(await h.captureWorkingWorkspaceV4(owner))
    return {expected,after,rollback,initial,error,parts:bytes[17],compressed:bytes.length}
  })
  expect(result.initial).toBe(42000)
  expect(result.parts).toBeGreaterThan(4)
  expect(result.after).toEqual(result.expected)
  expect(result.error).toMatch(/Constraint|BulkError/)
  expect(result.rollback).toEqual(result.expected)
})
