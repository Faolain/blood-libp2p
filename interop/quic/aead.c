// ns per 1424-byte packet, through the calls that ngtcp2 makes
#include <openssl/evp.h>
#include <openssl/core_names.h>
#include <openssl/crypto.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
static double now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1e9+t.tv_nsec;}
static void run(const EVP_CIPHER*c,const char*name,int len){
  static unsigned char key[32]={1},iv[12]={2},in[70000],out[70000],aad[20],tag[16];int l;
  EVP_CIPHER_CTX*e=EVP_CIPHER_CTX_new(),*d=EVP_CIPHER_CTX_new();
  EVP_EncryptInit_ex(e,c,NULL,key,NULL);EVP_DecryptInit_ex(d,c,NULL,key,NULL);
  EVP_CIPHER_CTX_ctrl(e,EVP_CTRL_AEAD_SET_IVLEN,12,NULL);EVP_CIPHER_CTX_ctrl(d,EVP_CTRL_AEAD_SET_IVLEN,12,NULL);
  int n=300000;double t=now();
  for(int i=0;i<n;i++){iv[0]=i;OSSL_PARAM p[]={OSSL_PARAM_construct_octet_string(OSSL_CIPHER_PARAM_AEAD_TAG,tag,16),OSSL_PARAM_construct_end()};
    EVP_EncryptInit_ex(e,NULL,NULL,NULL,iv);EVP_EncryptUpdate(e,NULL,&l,aad,20);EVP_EncryptUpdate(e,out,&l,in,len);EVP_EncryptFinal_ex(e,out+l,&l);EVP_CIPHER_CTX_get_params(e,p);}
  double a=(now()-t)/n;t=now();int ok=0;
  for(int i=0;i<n;i++){OSSL_PARAM p[]={OSSL_PARAM_construct_octet_string(OSSL_CIPHER_PARAM_AEAD_TAG,tag,16),OSSL_PARAM_construct_end()};
    EVP_DecryptInit_ex(d,NULL,NULL,NULL,iv);EVP_CIPHER_CTX_set_params(d,p);EVP_DecryptUpdate(d,NULL,&l,aad,20);EVP_DecryptUpdate(d,in,&l,out,len);ok+=EVP_DecryptFinal_ex(d,in+l,&l)>0;}
  double b=(now()-t)/n;
  printf("%-18s %6d B  seal %6.0f ns %5.2f GB/s  open %6.0f ns %5.2f GB/s ok=%d\n",name,len,a,len/a,b,len/b,ok==n);
}
int main(void){puts(OpenSSL_version(OPENSSL_VERSION));
 for(int k=0;k<2;k++){int len=k?1424:64;run(EVP_aes_128_gcm(),"aes-128-gcm",len);run(EVP_aes_256_gcm(),"aes-256-gcm",len);run(EVP_chacha20_poly1305(),"chacha20-poly1305",len);}return 0;}
