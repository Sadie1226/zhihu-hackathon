'use client'
import {useEffect,useState} from 'react'
import type {TripSummary} from '@/lib/social/trip-summary'
import {api} from './shell'
export function useTripSummary(tripId?:string,status?:string,revision=0){
 const [value,setValue]=useState<TripSummary|null>(null)
 const [failed,setFailed]=useState(false)
 useEffect(()=>{
  if(!tripId)return
  let controller:AbortController|null=null
  const read=async()=>{
   controller?.abort();const current=new AbortController();controller=current
   try{
    const result=await api<TripSummary>(`/api/trips/${encodeURIComponent(tripId)}/summary`,undefined,'GET',current.signal)
    if(result.tripId!==tripId)throw new Error('Invalid trip summary')
    if(!current.signal.aborted){setValue(result);setFailed(false)}
   }catch{if(!current.signal.aborted)setFailed(true)}
  }
  const visible=()=>{if(document.visibilityState==='visible')void read()}
  void read();const timer=setInterval(visible,15000)
  window.addEventListener('focus',visible);document.addEventListener('visibilitychange',visible)
  return()=>{controller?.abort();clearInterval(timer);window.removeEventListener('focus',visible);document.removeEventListener('visibilitychange',visible)}
 },[tripId,status,revision])
 return {summary:value?.tripId===tripId?value:null,failed}
}
