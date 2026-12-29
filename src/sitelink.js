'use strict';
/**
 * v5.6.2：推送消息里的页面链接（深链）。
 *
 * 站点访问地址来自「家庭设置 → 站点访问地址」（settings.site_url → config.siteUrl）。
 * 链接形如 `<站点访问地址>/#/todos/12` —— 与前端 hash 路由（v5.5.0）同一套约定：
 *   #/home  #/todos  #/todos/:id  #/moments  #/moments/:id
 *   #/records  #/records/:id  #/bills  #/me
 *
 * 没填站点访问地址时一律返回空串：模板里 {{链接}} 那一行会被 renderText 整行隐藏，
 * 不会发出半截链接（比发一个打不开的地址好）。
 */
const config = require('./config');

function base() {
  return String(config.siteUrl || '').replace(/\/+$/, '');
}

/** 拼一个站内 hash 深链；path 传 '/#/todos/12'、'#/todos/12' 或 '/todos/12' 均可 */
function url(path) {
  const b = base();
  if (!b) return '';
  let p = String(path == null ? '' : path).trim();
  if (!p) p = '/home';
  if (p.startsWith('#/')) p = '/' + p;              // '#/todos' → '/#/todos'
  else if (p.startsWith('/#')) { /* 已是 /#/... */ }
  else if (p.startsWith('/')) p = '/#' + p;          // '/todos' → '/#/todos'
  else p = '/#/' + p;
  return b + p;
}

const home = () => url('/#/home');
const todos = (id) => url('/#/todos' + (Number(id) > 0 ? '/' + Number(id) : ''));
const moments = (id) => url('/#/moments' + (Number(id) > 0 ? '/' + Number(id) : ''));
const records = (id) => url('/#/records' + (Number(id) > 0 ? '/' + Number(id) : ''));
const bills = () => url('/#/bills');
const me = () => url('/#/me');

module.exports = { base, url, home, todos, moments, records, bills, me };
