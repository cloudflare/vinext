#!/bin/bash
# cpu.sh <pid> <port> <conc> <secs> [route] -> CPU ms per request (whole process tree: pid + threads)
pid=$1; port=$2
cpu() { awk '{print $14+$15}' /proc/$pid/stat; }
a=$(cpu); out=$(node load.mjs http://localhost:$port $3 $4 $5); b=$(cpu)
n=$(echo "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(Object.values(j.status).reduce((x,y)=>x+y,0))})')
echo "$port ${5:-mix} cpu_ms/req=$(echo "scale=2; ($b-$a)*10/$n" | bc) $out"
