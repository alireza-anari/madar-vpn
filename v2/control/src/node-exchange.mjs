// Only called after node authentication. Never inspect or clone the response
// body: it may contain private credentials. D1 failures cannot reject a lease.
export async function observeExchange(ctx,db,auth,stage,now,run){
  let status=503;
  try{
    const response=await run();
    status=response.status;
    return response;
  }finally{
    if(ctx?.waitUntil){
      try{
        ctx.waitUntil(record(db,auth.id,auth.node.desired_revision,stage,now,status)
          .catch(()=>console.warn('NODE_EXCHANGE_UNAVAILABLE')));
      }catch{console.warn('NODE_EXCHANGE_SCHEDULING_FAILED');}
    }
  }
}

async function record(db,id,revision,stage,now,status){
  await db.prepare(
    'INSERT INTO node_exchange(node_id,stage,revision,observed_ms,http_status) VALUES(?,?,?,?,?) '+
    'ON CONFLICT(node_id,stage) DO UPDATE SET revision=excluded.revision, '+
    'observed_ms=excluded.observed_ms,http_status=excluded.http_status '+
    'WHERE excluded.observed_ms>node_exchange.observed_ms AND '+
    '(excluded.revision<>node_exchange.revision OR excluded.http_status<>node_exchange.http_status '+
    'OR excluded.observed_ms>=node_exchange.observed_ms+300000)'
  ).bind(id,stage,revision,now,status).run();
}

export async function exchangeSummary(db,node,now){
  try{
    const {results}=await db.prepare(
      'SELECT stage,http_status FROM node_exchange WHERE node_id=? AND revision=? AND observed_ms BETWEEN ? AND ?'
    ).bind(node.id,node.desired_revision,now-600000,now).all();
    const status=stage=>results.find(r=>r.stage===stage)?.http_status;
    const policy=status('policy'),health=status('health');
    const describe=(code,ok)=>!code?'گزارش تازه موجود نیست':code===200?ok:
      code===409?'ناسازگاری وضعیت یا نسخه':code>=500?'خطای سرویس مدیریت':'درخواست رد شد';
    return '\n📋 سیاست کاربران: '+describe(policy,'پاسخ امضاشده ساخته شد')+
      '\n📡 گزارش سلامت: '+describe(health,'پذیرفته شد')+
      (policy===200&&!health?'\nدریافت و اجرای سیاست روی سرور هنوز تأیید نشده است.':'');
  }catch{return '\nسوابق ارتباط فعلاً در دسترس نیست.';}
}
