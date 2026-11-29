export const MEMBER_PROFILE_BY_ID = `
  SELECT id, M_fisrt_name, M_last_name, lang, countries_id
  FROM members
  WHERE id = ?
  LIMIT 1
`;
