// Transient command fields default to inert, including during a full source
// import. Only an explicit callback recording triggers the coupled lease write.
export const websubSchemaStatements=[
  {id:'websub-recording-flag',sql:'ALTER TABLE public__websub_subscription ADD COLUMN __recording INTEGER NOT NULL DEFAULT 0 CHECK(__recording IN (0,1))'},
  {id:'websub-recording-lease',sql:'ALTER TABLE public__websub_subscription ADD COLUMN __lease_expires TEXT'},
  ...['INSERT','UPDATE OF __recording'].map((event,index)=>({id:'websub-recording-'+index,sql:`CREATE TRIGGER app_websub_record_${index} AFTER ${event} ON public__websub_subscription WHEN NEW.__recording=1 BEGIN
    UPDATE public__channel_platform_link SET websub_expires_at=NEW.__lease_expires
      WHERE NEW.callback_kind='youtube' AND platform='youtube' AND platform_channel_id=NEW.platform_channel_id;
    UPDATE public__clip_channel SET websub_expires_at=NEW.__lease_expires
      WHERE NEW.callback_kind='clips' AND platform='youtube' AND platform_channel_id=NEW.platform_channel_id AND review_status='approved';
    UPDATE public__websub_subscription SET __recording=0,__lease_expires=NULL
      WHERE callback_kind=NEW.callback_kind AND platform_channel_id=NEW.platform_channel_id;
  END`}))
];
