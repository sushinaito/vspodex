// One finite receipt delivery. Importing this helper performs no I/O.
// Callers classify an output failure using their already retained authority.
export function writeReviewOutput(stream,bytes,{signal,deadlineMs=5000}={}){
  return new Promise((resolve,reject)=>{
    let settled=false;
    const cleanup=()=>{clearTimeout(timer);stream.removeListener('error',failed);signal?.removeEventListener('abort',failed);};
    const failed=()=>{
      if(settled)return;settled=true;
      // Stop queued output; a partially delivered receipt is never usable.
      stream.destroy?.();
      reject(new Error('review_receipt_output_failed'));
      // Node invokes write callbacks before emitting the associated error.
      // Keep the listener through that turn to prevent an unhandled error.
      setImmediate(cleanup);
    };
    const timer=setTimeout(failed,Number.isFinite(deadlineMs)?Math.max(1,Math.min(5000,Math.floor(deadlineMs))):1);
    stream.on('error',failed);
    signal?.addEventListener('abort',failed,{once:true});
    if(signal?.aborted){failed();return;}
    try{stream.write(bytes,error=>{
      if(error){failed();return;}
      setImmediate(()=>{if(settled)return;settled=true;cleanup();resolve();});
    });}catch{failed();}
  });
}
