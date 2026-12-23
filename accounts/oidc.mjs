import * as oidc from 'openid-client';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {chapters} from '../guide.mjs';

const guideChapters=new Set(chapters.map(chapter=>chapter.id));
// After signing in, go back to the page the person was on: either an in-app hash
// or a known guide chapter (with optional section anchor), always on this site.
export function returnRoute(value){
  if(typeof value!=='string'||value.length>128)return '';
  if(/^#[a-z][a-z0-9/_-]{0,127}$/i.test(value))return value;
  const guide=/^\/guide(?:\/([a-z-]+))?(#[a-z][a-z0-9-]{0,63})?$/.exec(value);
  if(guide&&(!guide[1]||guideChapters.has(guide[1])))return value;
  return '';
}
export function returnLocation(value){
  const route=returnRoute(value);
  return !route?'/':route.startsWith('/')?route:'/'+route;
}
// Classify browser auth failures into plain-Chinese status pages (expired, denied, or unavailable).
export function authFailureView(error,{portalOrigin=null,next=null}={}){
  const status=error?.status,oauthError=typeof error?.error==='string'?error.error:'';
  const home=typeof portalOrigin==='string'&&/^https?:\/\//.test(portalOrigin)?new URL('/',portalOrigin).href:null;
  const serviceStatus=home?new URL('/account#amax',portalOrigin).href:null;
  const safeNext=returnRoute(next??error?.next);
  const loginHref=safeNext?'/auth/login?next='+encodeURIComponent(safeNext):'/auth/login';
  if(status===401||['invalid_grant','login_required','interaction_required'].includes(oauthError)){
    return {
      httpStatus:401,
      title:'需要重新登录',
      message:safeNext?'当前登录已失效，重新登录后回到刚才的页面。':'当前登录已失效，请重新登录。',
      actions:[
        {label:'重新登录',href:loginHref,primary:true},
        ...(home?[{label:'回主站',href:home}]:[]),
      ],
    };
  }
  if(status===403||oauthError==='access_denied'){
    return {
      httpStatus:403,
      title:'此账号暂不能使用 STARGATE',
      message:'账号尚未开通 STARGATE、已关闭或仍在同步。请查看服务状态，或联系站务管理员。',
      actions:serviceStatus
        ?[{label:'查看服务状态',href:serviceStatus,primary:true},{label:'回主站',href:home}]
        :[{label:'重新登录',href:loginHref,primary:true}],
    };
  }
  return {
    httpStatus:status===429?429:503,
    title:'暂时无法确认账号状态',
    message:status===429?'登录请求较多，请稍后重试，暂时不用改密码。':'请稍后重试，暂时不用改密码。',
    actions:[
      {label:'重试',href:loginHref,primary:true},
      ...(home?[{label:'回主站',href:home}]:[]),
    ],
  };
}
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));

export function centralLogin(service,origin,secure){
  const settings=service.accounts.config;
  const transactions=new Map();let discovered;
  const transactionName=secure?'__Host-amax_oidc':'amax_oidc';
  const transactionCookie=value=>`${transactionName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${value?300:0}${secure?'; Secure':''}`;
  async function configuration(){
    if(discovered)return discovered;
    const issuer=new URL(settings.issuer);
    const options=!secure&&['127.0.0.1','localhost'].includes(issuer.hostname)?{execute:[oidc.allowInsecureRequests]}:{};
    discovered=await oidc.discovery(issuer,settings.clientId,settings.clientSecret,undefined,options);
    oidc.enableNonRepudiationChecks(discovered);
    return discovered;
  }
  return async function handle(req,res,headers,cookie,previous){
    const current=new URL(req.url,origin);
    if(!['/auth/login','/auth/callback','/auth/register'].includes(current.pathname))return false;
    if(req.method!=='GET')return false;
    const redirect=(location,cookies=[])=>{res.writeHead(302,{...headers,Location:location,'Set-Cookie':cookies});res.end();return true;};
    if(current.pathname==='/auth/register')return redirect(new URL('/register',settings.portalOrigin).href);
    const config=await configuration();
    const begin=async(next,prompt,retried=false)=>{
      for(const [key,entry] of transactions)if(entry.expires<Date.now())transactions.delete(key);
      if(transactions.size>=512)throw Object.assign(Error('登录请求较多，请稍后重试。'),{status:429});
      const state=oidc.randomState(),nonce=oidc.randomNonce(),verifier=oidc.randomPKCECodeVerifier();
      const browser=randomBytes(32).toString('hex');
      const redirectTo=oidc.buildAuthorizationUrl(config,{redirect_uri:origin+'/auth/callback',scope:'openid profile portal',
        state,nonce,code_challenge:await oidc.calculatePKCECodeChallenge(verifier),code_challenge_method:'S256',
        ...(prompt?{prompt:'login'}:{})});
      transactions.set(state,{browser,nonce,verifier,next,retried,expires:Date.now()+300000});
      return redirect(redirectTo.href,[transactionCookie(browser)]);
    };
    if(current.pathname==='/auth/login')return begin(returnRoute(current.searchParams.get('next')),current.searchParams.get('prompt')==='login');
    const state=current.searchParams.get('state'),transaction=transactions.get(state);
    const browser=(req.headers.cookie||'').split(/;\s*/).find(part=>part.startsWith(transactionName+'='))?.slice(transactionName.length+1);
    const owned=!!transaction&&equal(browser,transaction.browser);
    if(!owned||transaction.expires<Date.now()){
      if(owned)transactions.delete(state);
      throw Object.assign(Error('登录验证已失效，请重新从登录入口开始。'),{status:401,...(owned&&transaction.next?{next:transaction.next}:{})});
    }
    transactions.delete(state);
    try{
      const tokens=await oidc.authorizationCodeGrant(config,current,{expectedState:state,expectedNonce:transaction.nonce,pkceCodeVerifier:transaction.verifier,idTokenExpected:true});
      // The next authenticated request refreshes the roster. No business
      // database write may come between the shared commit and the cookie.
      const token=service.accounts.oidcSession(tokens.claims(),previous);
      if(!token){
        if(!transaction.retried)return await begin(transaction.next,true,true);
        throw Object.assign(Error('请重新登录。'),{status:401});
      }
      return redirect(returnLocation(transaction.next),[cookie(token),transactionCookie('')]);
    }catch(error){
      if(transaction.next&&error&&typeof error==='object'&&!error.next)error.next=transaction.next;
      throw error;
    }
  };
}
