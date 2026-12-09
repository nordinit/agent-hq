export type PeopleAuthority = 'people.read' | 'people.manage' | 'people.roles_manage';
declare global {
  namespace Express {
    interface Request {
      peopleAuthority?: PeopleAuthority;
    }
  }
}
export function peopleAuthority(method: string, path: string): PeopleAuthority | null {
  if (method === 'GET' && /^\/people\/(users(?:\/\d+)?|roles|assignments)$/.test(path)) return 'people.read';
  if (
    (method === 'POST' && path === '/people/users') ||
    (['PUT', 'DELETE'].includes(method) && /^\/people\/users\/\d+$/.test(path))
  )
    return 'people.manage';
  if (
    (method === 'POST' && ['/people/roles', '/people/assignments'].includes(path)) ||
    (['PUT', 'DELETE'].includes(method) && /^\/people\/roles\/\d+$/.test(path)) ||
    (method === 'DELETE' && /^\/people\/assignments\/\d+$/.test(path))
  )
    return 'people.roles_manage';
  return null;
}
