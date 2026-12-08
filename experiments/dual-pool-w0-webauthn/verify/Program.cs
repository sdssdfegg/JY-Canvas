using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography;
using System.Collections.Generic;

sealed class Cbor {
    readonly byte[] b; public int P;
    public Cbor(byte[] bytes,int offset=0){b=bytes;P=offset;}
    public (int major, ulong n) Head(){
        if(P>=b.Length)throw new Exception("CBOR truncated");
        byte x=b[P++]; int m=x>>5, a=x&31; ulong n;
        if(a<24)n=(ulong)a;
        else if(a==24){Need(1);n=b[P++];}
        else if(a==25){Need(2);n=(ulong)(b[P]<<8|b[P+1]);P+=2;}
        else if(a==26){Need(4);n=((ulong)b[P]<<24)|((ulong)b[P+1]<<16)|((ulong)b[P+2]<<8)|b[P+3];P+=4;}
        else if(a==27){Need(8);n=0;for(int i=0;i<8;i++)n=(n<<8)|b[P++];}
        else throw new Exception("indefinite/reserved CBOR not supported");
        return(m,n);
    }
    void Need(int n){if(P+n>b.Length)throw new Exception("CBOR truncated");}
    public byte[] Bytes(){var h=Head();if(h.major!=2||h.n>int.MaxValue)throw new Exception("CBOR byte string expected");Need((int)h.n);var v=b.Skip(P).Take((int)h.n).ToArray();P+=(int)h.n;return v;}
    public string Text(){var h=Head();if(h.major!=3||h.n>int.MaxValue)throw new Exception("CBOR text expected");Need((int)h.n);var s=Encoding.UTF8.GetString(b,P,(int)h.n);P+=(int)h.n;return s;}
    public long Int(){var h=Head();if(h.major==0)return checked((long)h.n);if(h.major==1)return checked(-1-(long)h.n);throw new Exception("CBOR integer expected");}
    public int Map(){var h=Head();if(h.major!=5||h.n>1000)throw new Exception("CBOR map expected");return (int)h.n;}
    public void Skip(){
        var h=Head();
        if(h.major==2||h.major==3){if(h.n>int.MaxValue)throw new Exception("CBOR item too large");Need((int)h.n);P+=(int)h.n;}
        else if(h.major==4){for(ulong i=0;i<h.n;i++)Skip();}
        else if(h.major==5){for(ulong i=0;i<h.n;i++){Skip();Skip();}}
        else if(h.major==6)Skip();
        else if(h.major==7 && h.n>=24)throw new Exception("unsupported CBOR simple value");
    }
}
class Program {
    static byte[] Read(string d,string f)=>File.ReadAllBytes(Path.Combine(d,f));
    static string Txt(string d,string f)=>File.ReadAllText(Path.Combine(d,f)).Trim();
    static byte[] B64(string s){s=s.Replace('-','+').Replace('_','/');s=s.PadRight((s.Length+3)/4*4,'=');return Convert.FromBase64String(s);}
    static byte[] Hash(byte[] b)=>SHA256.HashData(b);
    static bool Eq(byte[] a,byte[] b)=>a.Length==b.Length&&CryptographicOperations.FixedTimeEquals(a,b);
    static (byte[] auth,byte[] cred,byte[] x,byte[] y,int alg) PublicFromAttestation(byte[] obj){
        var r=new Cbor(obj);byte[]? auth=null;int n=r.Map();
        for(int i=0;i<n;i++){string k=r.Text();if(k=="authData")auth=r.Bytes();else r.Skip();}
        if(auth==null||auth.Length<55)throw new Exception("attestation authData missing/truncated");
        int idLen=(auth[53]<<8)|auth[54];if(auth.Length<55+idLen+1)throw new Exception("credential ID truncated");
        byte[] cred=auth.Skip(55).Take(idLen).ToArray();
        var c=new Cbor(auth,55+idLen);int count=c.Map();long kty=0,alg=0,crv=0;byte[]? x=null,y=null;
        for(int i=0;i<count;i++){long key=c.Int();if(key==1)kty=c.Int();else if(key==3)alg=c.Int();else if(key==-1)crv=c.Int();else if(key==-2)x=c.Bytes();else if(key==-3)y=c.Bytes();else c.Skip();}
        if(kty!=2||alg!=-7||crv!=1||x==null||y==null||x.Length!=32||y.Length!=32)throw new Exception("only COSE EC2 P-256 ES256 keys are supported");
        return(auth,cred,x,y,(int)alg);
    }
    static bool Verify(byte[] client,byte[] auth,byte[] sig,byte[] assertionCred,byte[] registeredCred,byte[] x,byte[] y,string expectedChallenge,string expectedOrigin,string rp){
        try{
            using var j=JsonDocument.Parse(client);var root=j.RootElement;
            if(root.GetProperty("type").GetString()!="webauthn.get")return false;
            if(root.GetProperty("origin").GetString()!=expectedOrigin)return false;
            if(root.TryGetProperty("crossOrigin",out var co)&&co.ValueKind==JsonValueKind.True)return false;
            if(root.GetProperty("challenge").GetString()!=expectedChallenge)return false;
            if(auth.Length<37)return false;
            byte flags=auth[32];if((flags&0x01)==0||(flags&0x04)==0)return false;
            if(!Eq(auth.Take(32).ToArray(),Hash(Encoding.UTF8.GetBytes(rp))))return false;
            if(!Eq(assertionCred,registeredCred))return false;
            byte[] clientHash=Hash(client);byte[] signed=new byte[auth.Length+clientHash.Length];
            Buffer.BlockCopy(auth,0,signed,0,auth.Length);Buffer.BlockCopy(clientHash,0,signed,auth.Length,clientHash.Length);
            var p=new ECParameters{Curve=ECCurve.NamedCurves.nistP256,Q=new ECPoint{X=x,Y=y}};
            using var e=ECDsa.Create(p);
            return e.VerifyData(signed,sig,HashAlgorithmName.SHA256,DSASignatureFormat.Rfc3279DerSequence);
        }catch{return false;}
    }
    static bool Test(string name,Func<bool> f){bool ok=false;try{ok=f();}catch{}Console.WriteLine($"{name}: {(ok?"PASS":"FAIL")}");return ok;}
    static int Main(string[] a){
        if(a.Length<4){Console.WriteLine("Usage: w0_verify.exe <evidence-directory> <trusted-challenge-base64url> <trusted-origin> <trusted-rp-id>");return 2;}
        try{
            string d=a[0];byte[] att=Read(d,"attestationObject.bin"), client=Read(d,"assertion-clientData.json"), auth=Read(d,"authenticatorData.bin"), sig=Read(d,"signature.bin"), cred=Read(d,"credentialId.bin"), registeredId=Read(d,"registeredCredentialId.bin");
            string challenge=a[1],origin=a[2],rp=a[3];
            var pub=PublicFromAttestation(att);
            if(!Eq(registeredId,pub.cred))throw new Exception("native registered credential ID does not match attestation credential ID");
            Console.WriteLine("Registration credential ID consistency: PASS");
            Func<byte[],byte[],byte[],byte[],byte[],string,string,string,bool> v=(cl,au,si,ci,ri,ch,ori,rpi)=>Verify(cl,au,si,ci,ri,pub.x,pub.y,ch,ori,rpi);
            bool good=v(client,auth,sig,cred,registeredId,challenge,origin,rp);
            Console.WriteLine($"Base assertion: {(good?"PASS":"FAIL")}; algorithm=ES256; UP={(auth[32]&1)!=0}; UV={(auth[32]&4)!=0}");
            if(!good)return 3;
            int failed=0;
            byte[] badChallenge=B64(challenge);badChallenge[0]^=1;string bc=Convert.ToBase64String(badChallenge).TrimEnd('=').Replace('+','-').Replace('/','_');
            string clientText=Encoding.UTF8.GetString(client);
            byte[] badChallengeClient=Encoding.UTF8.GetBytes(clientText.Replace("\"challenge\":\""+challenge+"\"","\"challenge\":\""+bc+"\""));
            if(Test("Tamper clientData challenge rejected",()=>!v(badChallengeClient,auth,sig,cred,pub.cred,challenge,origin,rp)))failed++;
            byte[] badOriginClient=Encoding.UTF8.GetBytes(clientText.Replace("\"origin\":"+JsonSerializer.Serialize(origin),"\"origin\":"+JsonSerializer.Serialize(origin+"-tampered")));
            if(Test("Tamper clientData Origin rejected",()=>!v(badOriginClient,auth,sig,cred,pub.cred,challenge,origin,rp)))failed++;
            if(Test("Tamper expected RP ID rejected",()=>!v(client,auth,sig,cred,pub.cred,challenge,origin,rp+"-tampered")))failed++;
            byte[] badAuth=(byte[])auth.Clone();badAuth[10]^=1;
            if(Test("Tamper authenticatorData rejected",()=>!v(client,badAuth,sig,cred,pub.cred,challenge,origin,rp)))failed++;
            byte[] badSig=(byte[])sig.Clone();badSig[badSig.Length-1]^=1;
            if(Test("Tamper signature rejected",()=>!v(client,auth,badSig,cred,pub.cred,challenge,origin,rp)))failed++;
            byte[] noUv=(byte[])auth.Clone();noUv[32]=(byte)(noUv[32]&~0x04);
            if(Test("Clear UV flag rejected",()=>!v(client,noUv,sig,cred,pub.cred,challenge,origin,rp)))failed++;
            byte[] badCred=(byte[])cred.Clone();badCred[0]^=1;
            if(Test("Different credential ID rejected",()=>!v(client,auth,sig,badCred,pub.cred,challenge,origin,rp)))failed++;
            Console.WriteLine($"Tamper tests rejected: {7-failed}/7");
            Console.WriteLine("Trust inputs were supplied independently on the verifier command line; observed-origin/rp metadata files are not trusted.");
            Console.WriteLine("This verifies signed Origin equality, not whether the native caller truthfully sourced that Origin.");
            return failed==0?0:4;
        }catch(Exception e){Console.Error.WriteLine("VERIFY ERROR: "+e.Message);return 5;}
    }
}