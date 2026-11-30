export const LOGIN_MEMBER = `
SELECT m.id, m.M_passw
FROM verified_mobile_numbers v
JOIN members m ON m.id = v.member_id
WHERE v.mobile_number = ?
  AND v.status = 'verified'
  AND v.isduplicatePhones = 0
  AND m.active = 1
  AND m.M_passw <> ''
LIMIT 2
`;

export const MEMBER_ACTIVE = `
SELECT id
FROM members
WHERE id = ? AND active = 1
LIMIT 1
`;

export const MEMBER_ROLES = `
  SELECT a.item_name
  FROM cm_user u
  JOIN cm2_auth_assignment a ON a.user_id = u.id
  WHERE u.member_id = ? AND u.status = 10
`;
