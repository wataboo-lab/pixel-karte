// Application tables only. Insertion order preserves the CLI counts format.
export const recoveryTables = {
  customers:{mode:"restore",count:true,sequence:true},
  visits:{mode:"restore",count:true,sequence:true},
  staff:{mode:"restore",count:true,sequence:true,reason:"削除再適用後も全員無効"},
  audit_events:{mode:"restore",count:true,sequence:true},
  visit_options:{mode:"restore",count:true,sequence:true,since:3},
  images:{mode:"restore",count:true,sequence:true,since:4,reason:"台帳のみ。R2実体は別保管"},
  counseling_items:{mode:"restore",sequence:true,since:9},
  channel_options:{mode:"restore",sequence:true,since:9,reason:"全列を保持（0010以降はsort_orderを含む）"},
  feature_flags:{mode:"restore",since:9},
  drafts:{mode:"restore",sequence:true,since:11},
  tasks:{mode:"restore",sequence:true,since:11},
  settings:{mode:"restore",count:true,since:6},
  store_identity:{mode:"restore"},
  deletion_jobs:{mode:"restore",sequence:true},
  restored_deletions:{mode:"restore"},
  access_events:{mode:"discard",reason:"旧環境の認証拒否記録"},
  deletion_checks:{mode:"discard",reason:"削除承認を持ち越さない"},
  sessions:{mode:"discard",since:5,reason:"再認証必須"},
  agent_tokens:{mode:"revoke",since:8,reason:"全資格を失効させ再発行"},
  login_attempts:{mode:"discard",since:5,reason:"旧環境の一時制限"}
};
