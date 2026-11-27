import json,sys
def walk(n,out,path):
    b=n.get('bounds');
    for c in n.get('children',[]):
        cb=c.get('bounds')
        if b and cb and cb[0]+cb[2]>b[0]+b[2]+1 and cb[2]>0:
            out.append((round(cb[0]+cb[2]-(b[0]+b[2])),c.get('role'),(c.get('name') or '')[:50],cb))
        walk(c,out,path)
d=json.load(open(sys.argv[1]));o=[];walk(d['accessibility'],o,'')
for x in o[:25]:print(x)
print(len(o),'overflows')
