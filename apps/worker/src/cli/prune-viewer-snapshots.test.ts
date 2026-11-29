import {afterEach,beforeEach,expect,test,vi} from 'vitest';
const mocks=vi.hoisted(()=>({execute:vi.fn(),retention:vi.fn()}));
vi.mock('../lib/db',()=>({db:()=>({execute:mocks.execute})}));
vi.mock('../lib/viewer-retention',()=>({runViewerRetention:mocks.retention}));
import {runPruneViewerSnapshots} from './prune-viewer-snapshots';
beforeEach(()=>{mocks.execute.mockReset();mocks.retention.mockReset();vi.stubEnv('VIEWER_SNAPSHOT_RETENTION_DAYS','180');});
afterEach(()=>vi.unstubAllEnvs());
test.each(['0','1'])('migrated schema always runs bounded expiry; conversion flag=%s only controls rollups',async flag=>{
 vi.stubEnv('VIEWER_SNAPSHOT_ROLLUP_ENABLED',flag);mocks.execute.mockResolvedValue([{available:true}]);
 const signal=new AbortController().signal;await runPruneViewerSnapshots({signal});
 expect(mocks.execute).toHaveBeenCalledOnce();
 expect(mocks.retention).toHaveBeenCalledWith(expect.anything(),180,signal,Date.now,flag==='1');
});
test('pre-migration schema retains legacy raw expiry without calling a missing function',async()=>{
 vi.stubEnv('VIEWER_SNAPSHOT_ROLLUP_ENABLED','0');mocks.execute.mockResolvedValueOnce([{available:false}]).mockResolvedValueOnce([{deleted:0}]);
 await runPruneViewerSnapshots({signal:new AbortController().signal});
 expect(mocks.execute).toHaveBeenCalledTimes(2);expect(mocks.retention).not.toHaveBeenCalled();
});
