import { operatorSessionCookieName } from './operatorSession';
export async function personCookieName(operatorToken: string) {
  return (await operatorSessionCookieName(operatorToken)) + '_person';
}
