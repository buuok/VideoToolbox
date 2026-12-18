'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
function writableDirectory(directory,{create=true}={}){
    if(create)fs.mkdirSync(directory,{recursive:true});
    if(!fs.statSync(directory).isDirectory())throw Error('不是文件夹');
    const probe=path.join(directory,'.videokit-write-'+crypto.randomUUID());
    try{fs.writeFileSync(probe,'',{flag:'wx'});}finally{if(fs.existsSync(probe))fs.unlinkSync(probe);}
    return directory;
}
function resolveData(executableDir,fallback,{localFolder='development-data'}={}){
    const link=path.join(executableDir,'.videokit-development-data.json');
    if(fs.existsSync(link)){
        let saved;try{saved=JSON.parse(fs.readFileSync(link,'utf8'));}catch(_){throw Error('数据目录配置损坏，请恢复 .videokit-development-data.json。原工程未删除。');}
        if(!path.isAbsolute(saved.path||''))throw Error('数据目录配置必须是完整路径。原工程未删除。');
        try{return {root:writableDirectory(saved.path,{create:false}),warnings:[]};}
        catch(e){throw Error(`原数据目录不可访问：${saved.path}\n请连接原磁盘或恢复该目录，再启动软件。不要新建空目录代替原工程。\n${e.message}`);}
    }
    const local=path.join(executableDir,localFolder),existing=fs.existsSync(local);
    try{return {root:writableDirectory(local),warnings:[]};}
    catch(e){
        if(existing)throw Error(`现有数据目录不可写：${local}\n请修复权限或把整个软件文件夹移动到可写位置。原工程未删除。`);
        return {root:writableDirectory(fallback),warnings:['程序目录不可写，已使用当前用户的数据目录：'+fallback]};
    }
}
module.exports={writableDirectory,resolveData};
