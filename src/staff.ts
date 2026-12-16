// Reserved non-addresses cannot collide with valid email or no-email:<uuid>.
// Keep the row for audit and deletion job foreign keys, including on restore.
export const deletedStaff = "email=('deleted:' || id)";
export const eraseStaff = "active=0,role='staff',display_name='削除済み',email='deleted:' || id,issuer=NULL,subject=NULL";
export const eraseCredentials = "login_id=NULL,password_hash=NULL";
