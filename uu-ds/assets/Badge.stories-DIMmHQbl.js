import{j as e,R as l}from"./iframe-Wivjf1MN.js";import{B as r}from"./Badge-6JZH668g.js";const p={title:"Component/Giao tiếp/Badge",component:r,args:{tone:"neutral",children:"Label"},argTypes:{tone:{control:"radio",options:["neutral","success","warning","error"]}}},o={},a={name:"4 tone",parameters:{controls:{disable:!0}},render:()=>e.jsxs(l,{children:[e.jsx(r,{tone:"neutral",children:"Bản nháp"}),e.jsx(r,{tone:"success",children:"Đã giao"}),e.jsx(r,{tone:"warning",children:"Giao một phần"}),e.jsx(r,{tone:"error",children:"Đã huỷ"})]})};var n,t,s;o.parameters={...o.parameters,docs:{...(n=o.parameters)==null?void 0:n.docs,source:{originalSource:"{}",...(s=(t=o.parameters)==null?void 0:t.docs)==null?void 0:s.source}}};var c,d,i;a.parameters={...a.parameters,docs:{...(c=a.parameters)==null?void 0:c.docs,source:{originalSource:`{
  name: '4 tone',
  parameters: {
    controls: {
      disable: true
    }
  },
  render: () => <Row>
      <Badge tone="neutral">Bản nháp</Badge>
      <Badge tone="success">Đã giao</Badge>
      <Badge tone="warning">Giao một phần</Badge>
      <Badge tone="error">Đã huỷ</Badge>
    </Row>
}`,...(i=(d=a.parameters)==null?void 0:d.docs)==null?void 0:i.source}}};const m=["Playground","Tones"],B=Object.freeze(Object.defineProperty({__proto__:null,Playground:o,Tones:a,__namedExportsOrder:m,default:p},Symbol.toStringTag,{value:"Module"}));export{o as P,B as S,a as T};
